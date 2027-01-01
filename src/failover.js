// 额度用完时自动换用: a reply that fails because its account cannot work right now (plan or
// weekly limit reached, no balance, logged out) or because the computer it runs on cannot be
// reached starts again on the next runtime of an ordered chain the owner set, with the
// conversation so far (the way a switch of service in the picker carries it, see routes-chat.js
// turnPlan / codexThreadPlan / geminiSessionPlan). The new reply is a sibling of the failed one
// and opens with a card saying what moved and why; each move is audited and notified.
//
// Off until the owner turns it on (Settings › AI 服务, or the assistant-tasks tools); a scheduled
// task with its own backup (task-fallback.js) moves to it whether or not the chain is on. Ordinary
// errors, stops, timeouts and tool failures never move; each runtime is used once per reply.
//
// An agent on another platform (webhook-agents.js) has no part in it: what was meant for it is not
// given to anyone else, and nothing is given to it that the owner did not send there. The one
// exception is a task whose own backup it is: the owner picked it for that task's runs.
import { connectionStage, remoteExit } from './ssh-diagnostics.js';
import { ACCOUNT_FAILURE } from './remote-runtimes.js';
import { AUTH_ERROR } from './codex.js';
import { VERIFICATION_REQUIRED } from './gemini-protocol.js';
import { AGENT_PROVIDER, catalogKey, idOfRuntime, isAgent } from './runtimes.js';
import { continueReply } from './continue-reply.js';
import { continuedTask } from './task-fallback.js';
import { poolNotice, safeToContinue } from './task-pool.js';

export const FAILOVER_SCOPES = ['all', 'scheduledOnly', 'codexChat'];
const localCodex = (rt) => rt?.provider === 'codex' && !rt.machine;
const COMPACT_RE = /^\/compact(?:\s|$)/;
export const REASON_TEXT = {
  limit: '额度已用完', balance: '余额不足', login: '登录已失效', verify: '账号验证未通过', offline: '电脑连不上',
};

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const clip = (s, n = 200) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
// 「Claude 额度已用完」, 「Codex · ChatGPT（GPT-5.5）继续」: a space only after Latin text.
const sp = (s) => (/[A-Za-z0-9]$/.test(s) ? `${s} ` : s);
/** 「Claude 额度已用完」 */
const why = (name, cause) => `${sp(name)}${REASON_TEXT[cause.kind]}`;

/** The owner's setting as kept in prefs.json (`prefs.failover`); off until turned on. */
export function failoverSettings(prefs) {
  const f = prefs?.failover && typeof prefs.failover === 'object' ? prefs.failover : {};
  return {
    enabled: f.enabled === true,
    scope: FAILOVER_SCOPES.includes(f.scope) ? f.scope : 'all',
    chain: (Array.isArray(f.chain) ? f.chain : []).filter((e) => e && typeof e.runtime === 'string' && e.runtime)
      .map((e) => ({ runtime: e.runtime, model: e.model || null, effort: e.model && e.effort ? e.effort : null })),
  };
}

/**
 * A change from the page or the assistant-tasks tools, checked against what is installed.
 * `chain` replaces the whole list; a runtime listed twice is kept once; without a model the
 * runtime's default model and effort are used.
 */
export function cleanFailover(patch, current, { resolveRuntime, catalog }) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw bad('设置格式错误');
  const next = { ...current };
  if (patch.enabled !== undefined) next.enabled = patch.enabled === true;
  if (patch.scope !== undefined) {
    if (!FAILOVER_SCOPES.includes(patch.scope)) throw bad('不支持的适用范围');
    next.scope = patch.scope;
  }
  if (patch.chain !== undefined) {
    if (!Array.isArray(patch.chain)) throw bad('换用顺序格式错误');
    const seen = new Set();
    next.chain = [];
    for (const raw of patch.chain) {
      const id = String(raw?.runtime || '');
      if (seen.has(id)) continue;
      const rt = resolveRuntime(id);
      if (!rt) throw bad(`没有这个 AI 服务或账号：${id || '（空）'}`);
      if (isAgent(rt)) throw bad('外部智能体不能加入换用顺序：内容只发给你选定的那一个');
      seen.add(id);
      let model = raw.model ? String(raw.model) : null;
      let effort = model && raw.effort ? String(raw.effort) : null;
      const key = catalogKey(rt);
      // A computer that is off has no model list yet: its model is checked when the reply moves.
      if (model && catalog.modelsFor(key).length) {
        let m;
        try { m = catalog.validate(model, effort, key); } catch (err) { throw bad(err.message); }
        model = m.value;
        effort = effort || null;
      }
      next.chain.push({ runtime: id, model, effort });
    }
  }
  return next;
}

const kindOf = (text) => (/balance|out of credits/i.test(text) ? 'balance' : /limit|quota/i.test(text) ? 'limit' : 'login');

/**
 * Why a finished reply may move on, from the same words the services use to mark themselves
 * unavailable (ACCOUNT_FAILURE, Codex's AUTH_ERROR, Antigravity's VALIDATION_REQUIRED) or a
 * computer that cannot be reached; null for everything else.
 */
export function failoverCause({ status, error, provider = null, remote = false, connectionStage = null }) {
  if (status !== 'error' || !error || provider === AGENT_PROVIDER) return null;
  const text = String(error);
  if (remote && connectionStage) return { kind: 'offline', text };
  if (ACCOUNT_FAILURE.test(text)) return { kind: kindOf(text), text };
  if (provider === 'codex' && AUTH_ERROR.test(text)) return { kind: 'login', text };
  if (provider === 'gemini' && VERIFICATION_REQUIRED.test(text)) return { kind: 'verify', text };
  return null;
}

/** What an ACP service told by its error code rather than in words (acp-errors.js). */
const ACP_CAUSE = { auth: 'login', quota_exhausted: 'limit', verification_required: 'verify' };

/** A service that says it cannot take replies now (checked before a scheduled task starts). */
export function unavailableCause(availability) {
  const a = availability || {};
  if (a.state === 'limit' || a.state === 'balance') return { kind: a.state, text: a.message || '' };
  if (a.state === 'quota_exhausted') return { kind: 'limit', text: a.message || '' };
  if (a.waitable) return null; // about to come back: the reply waits for it first
  if (a.state === 'offline') return { kind: 'offline', text: a.message || '' };
  if (a.state === 'authentication_required') return { kind: 'login', text: a.message || '' };
  if (a.state === 'verification_required') return { kind: 'verify', text: a.message || '' };
  if (a.state === 'error' && ACCOUNT_FAILURE.test(a.message || '')) return { kind: kindOf(a.message), text: a.message };
  return null;
}

// Both are a limit that may reset: 「out of credits」 is also what a ChatGPT workspace says when its
// 5 hours are used up. Which it is, the usage tells (limit-reset.js).
const LIMIT_KINDS = ['limit', 'balance'];

const textOf = (msg) => (msg?.parts || []).map((p) => p.text || '').join('');

export class Failover {
  /** @param rt  runtime-manager.js; @param runs  RunManager; @param scheduler  TaskScheduler */
  constructor({ log = console, rt, catalog, runs, store, audit = null, notifications = null, scheduler = null, getPrefs, setPrefs }) {
    Object.assign(this, { log, rt, catalog, runs, store, audit, notifications, scheduler, getPrefs, setPrefs });
    this.chats = null;
  }

  /**
   * Connects the chat routes (they start the new reply) and the assistant-tasks tools. Returns
   * the scheduler's `fire`: a task whose runtime cannot take replies starts on the chain instead.
   */
  attach(chats, taskMcp = null) {
    this.chats = chats;
    if (taskMcp) taskMcp.failover = this;
    return (task) => this.fireTask(task, chats.fireScheduledTask);
  }

  settings() { return failoverSettings(this.getPrefs()); }

  async update(patch) {
    const next = cleanFailover(patch, this.settings(), { resolveRuntime: this.rt.resolveRuntime, catalog: this.catalog });
    await this.setPrefs({ ...this.getPrefs(), failover: next });
    this.log.info(`额度用完时自动换用：${next.enabled ? `开启（${next.scope}）` : '关闭'} ${next.chain.map((e) => e.runtime).join(' → ')}`);
    return next;
  }

  /** A task's own backup replaces the owner's chain for that task's replies, on or off. */
  settingsFor(task) {
    return task?.fallback ? { enabled: true, scope: 'all', chain: [task.fallback] } : this.settings();
  }

  applies(scheduled, from, cause, s = this.settings()) {
    if (!s.enabled || !s.chain.length) return false;
    if (s.scope === 'codexChat') {
      return !scheduled && localCodex(from) && LIMIT_KINDS.includes(cause?.kind)
        && s.chain.some((e) => e.runtime === idOfRuntime(from));
    }
    return s.scope === 'all' || scheduled;
  }

  /** The chain's runtimes this reply has not used yet, in order. @param agents  see the top of this file */
  candidates(tried, s = this.settings(), { agents = false } = {}) {
    const out = [];
    const seen = new Set(tried);
    const { chain, scope } = s;
    for (const e of chain) {
      const rt = this.rt.resolveRuntime(e.runtime);
      if (scope === 'codexChat' && !localCodex(rt)) continue;
      if (isAgent(rt) && !agents) continue;
      const id = rt && idOfRuntime(rt);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ ...e, id, rt });
    }
    return out;
  }

  nameOf(rt, model = null) {
    const id = idOfRuntime(rt);
    const entry = this.rt.runtimeList().find((r) => r.id === id);
    const name = entry?.short || entry?.name || this.rt.providerName(rt?.provider) || id;
    const m = model && this.catalog.find(model, catalogKey(rt));
    return m ? `${name}（${m.displayName}）` : name;
  }

  /** The card the new reply opens with; `tried` keeps every runtime used, so none is used twice. */
  lead(from, to, cause, tried) {
    const fromName = this.nameOf(from);
    const toName = this.nameOf(to.rt, to.model);
    return {
      type: 'notice',
      text: `${why(fromName, cause)}，这条回复改由 ${sp(toName)}继续。`,
      failover: {
        from: idOfRuntime(from), to: to.id, fromName, toName, reason: cause.kind, detail: clip(cause.text), tried: [...tried], at: new Date().toISOString(),
      },
    };
  }

  /** Only service unavailability may move an interactive turn; project and permission gates still apply. */
  async beforeChat(from, select) {
    const cause = unavailableCause(this.rt.serviceOf(catalogKey(from))?.availability);
    if (!cause || !this.applies(false, from, cause)) return null;
    const tried = [idOfRuntime(from)];
    for (const c of this.candidates(tried)) {
      tried.push(c.id);
      try {
        const sel = await select(c);
        return { sel, lead: this.lead(from, c, cause, tried), cause };
      } catch (err) {
        if (![400, 409].includes(err.status)) throw err;
      }
    }
    return null;
  }

  /** Why a finished reply could not go on where it ran, or null. */
  causeOf(run, status, error) {
    const { msg } = run;
    if (status !== 'error' || run.stopRequested || run.timedOut || !msg?.requested) return null;
    const kind = ACP_CAUSE[msg.acpError?.kind];
    if (kind) return { kind, text: REASON_TEXT[kind] };
    const outcome = run.remote && remoteExit(run.child, run.stderr, run.child?.exitCode);
    return failoverCause({ status, error, provider: msg.provider || msg.requested.provider, remote: Boolean(run.remote), connectionStage: connectionStage(outcome) });
  }

  /** Which runtime and model a reply ran into a limit on, or null (for limit-rerun.js). */
  limitOf(run, status, error) {
    if (poolNotice(run.msg)) return null;
    if (!LIMIT_KINDS.includes(this.causeOf(run, status, error)?.kind)) return null;
    return { runtime: idOfRuntime(run.msg.requested), model: run.msg.modelUsed || run.msg.requested.model };
  }

  /** False if ineligible; otherwise the one pending transition owns this turn until it settles. */
  take(run, status, error) {
    const { msg, conv } = run;
    const cause = this.chats && this.causeOf(run, status, error);
    if (!cause) return false;
    const taskId = run.scheduledTaskId || msg.scheduledTaskId || null;
    if (taskId && (poolNotice(msg) || this.scheduler?.get(taskId)?.accountPool != null)) {
      // A pool is a closed allowlist, even if disabled or edited mid-turn.
      if (!poolNotice(msg) || !this.pool) return false;
      if (LIMIT_KINDS.includes(cause.kind)) this.pool.refuse(run);
      if (!safeToContinue(run)) {
        run.poolError = '账号不可用，已有操作可能生效。请核对原对话后继续，未自动重试。';
        return false;
      }
      return this.moveInPool(run, taskId, cause, error).catch(err => {
        run.poolError = '账号池未接管：' + err.message;
        return false;
      });
    }
    const s = this.settingsFor(taskId ? this.scheduler?.get(taskId) : continuedTask(this.scheduler, conv, msg));
    if (!this.applies(Boolean(taskId), msg.requested, cause, s)) return false;
    const user = conv.messages.find((m) => m.id === msg.parentId);
    if (!user || COMPACT_RE.test(textOf(user))) return false;
    const earlier = msg.parts.find((p) => p.failover)?.failover.tried || [];
    const tried = [...new Set([...earlier, idOfRuntime(msg.requested)])];
    const list = this.candidates(tried, s, { agents: Boolean(taskId) });
    if (!list.length) {
      this.record(conv, 'exhausted', `${why(this.nameOf(msg.requested), cause)}，没有可换用的服务：${clip(cause.text, 160)}`);
      return false;
    }
    return this.moveOn(run, cause, tried, list, taskId, error)
      .catch((err) => { this.log.warn('自动换用失败', err.message); return false; });
  }

  async moveInPool(run, taskId, cause, error) {
    const { conv, msg } = run;
    const task = this.scheduler.get(taskId);
    const rec = this.scheduler.runLog.running(run.id);
    const user = conv.messages.find(m => m.id === msg.parentId);
    if (!task || !rec || !user || COMPACT_RE.test(textOf(user)) || rec.taskUpdatedAt !== task.updatedAt
      || rec.taskId !== taskId || rec.conversationId !== conv.id || (task.projectId ?? null) !== (conv.projectId ?? null)
      || task.model !== msg.requested.model || (task.effort || null) !== (msg.requested.effort || null)) return false;
    const earlier = poolNotice(msg).failover?.tried || [];
    const tried = [...new Set([...earlier, idOfRuntime(msg.requested)])];
    return this.pool.dispatch({ ...task }, tried, async (c, { decision, guard, note }) => {
      if (this.store.get(conv.id) !== conv || this.runs.isRunning(conv.id) || conv.leafId !== msg.id) return false;
      const lead = this.lead(msg.requested, c, cause, [...tried, c.id]);
      lead.accountPool = true;
      lead.text += ' ' + decision;
      lead.failover.previous = msg.id;
      let started = false;
      try {
        await continueReply(this.chats, conv, msg, { runtime: c.id, model: c.model, effort: c.effort }, {
          lead, why: error, task: { ...task, poolGuard: guard },
          onStarted: id => {
            started = true;
            this.scheduler.runLog.alias(run.id, id);
            return note(id);
          },
        });
        this.announce(conv, lead, cause, taskId);
        return true;
      } catch (err) {
        if (!started) throw err;
        this.log.warn('接管已启动，对话保存或通知失败', taskId);
        return true;
      }
    });
  }

  async moveOn(run, cause, tried, list, taskId, error) {
    const { msg, conv } = run;
    const task = taskId ? this.scheduler?.get(taskId) : null;
    const expectedProjectId = msg.projectId === undefined ? conv.projectId ?? null : msg.projectId;
    if ((conv.projectId ?? null) !== expectedProjectId || (taskId && (!task || (task.projectId ?? null) !== expectedProjectId))) return false;
    for (const c of list) {
      // The owner went on with this chat meanwhile: the failed reply stays as it is.
      if (this.store.get(conv.id) !== conv || this.runs.isRunning(conv.id) || conv.leafId !== msg.id) return false;
      tried.push(c.id);
      const lead = this.lead(msg.requested, c, cause, tried);
      lead.failover.previous = msg.id;
      try {
        await continueReply(this.chats, conv, msg, { runtime: c.id, model: c.model, effort: c.effort }, {
          lead, why: error, task, onStarted: (id) => this.scheduler?.runLog.alias(run.id, id),
        });
        this.announce(conv, lead, cause, taskId);
        return true;
      } catch (err) {
        this.log.warn(`自动换用到 ${c.id} 没能开始：${err.message}`);
      }
    }
    this.record(conv, 'exhausted', `${why(this.nameOf(msg.requested), cause)}，换用的服务都没能开始`);
    return false;
  }

  /** scheduler.fire: a task whose own runtime says it cannot take replies starts on the chain. */
  async fireTask(task, fire) {
    if (task.accountPool != null) return this.pool.fire(task, fire);
    try {
      return await fire(task);
    } catch (err) {
      const own = this.rt.providerOfTask(task);
      const from = own && this.rt.resolveRuntime(idOfRuntime(own));
      const cause = !err.retry && from && unavailableCause(this.rt.serviceOf(catalogKey(from))?.availability);
      if (!cause) throw err;
      if (err.extra?.unavailable && LIMIT_KINDS.includes(cause.kind)) {
        err.limit = { runtime: idOfRuntime(from), model: task.model || this.rt.defaultSel(catalogKey(from)).model };
      }
      const s = this.settingsFor(task);
      if (!this.applies(true, null, null, s)) throw err;
      const tried = [idOfRuntime(from)];
      for (const c of this.candidates(tried, s, { agents: true })) {
        tried.push(c.id);
        const lead = this.lead(from, c, cause, tried);
        try {
          const started = await fire({
            ...task, provider: c.rt.provider, account: c.rt.account ?? null, machine: c.rt.machine || null,
            model: c.model, effort: c.effort, failoverLead: lead,
          });
          this.announce(this.store.get(started.conversationId) || { id: started.conversationId, title: task.name }, lead, cause, task.id);
          return started;
        } catch (next) {
          if (next.retry) throw next;
          this.log.warn(`定时任务换用到 ${c.id} 没能开始：${next.message}`);
        }
      }
      throw err;
    }
  }

  announce(conv, lead, cause, taskId = null) {
    const f = lead.failover;
    this.record(conv, cause.kind, `${f.fromName} → ${f.toName}：${clip(cause.text, 160)}`);
    this.notifications?.dispatch({
      kind: 'failover', severity: 'high',
      title: `已换用 ${f.toName}：${conv.title || '对话'}`,
      body: `${why(f.fromName, cause)}${cause.text ? `（${clip(cause.text, 120)}）` : ''}，这条回复改由 ${sp(f.toName)}继续。`,
      convId: conv.id || null, taskId,
    }).catch(() => {});
    this.log.info(`自动换用 conv=${conv.id} ${f.from} → ${f.to}（${cause.kind}）`);
  }

  record(conv, decision, summary) {
    this.audit?.record({ action: 'failover', actor: 'system', convId: conv?.id || null, projectId: conv?.projectId || null, decision, summary }).catch(() => {});
  }

  /** The assistant-tasks tools (failover-tools.js). */
  async toolCall(name, args = {}) {
    if (name === 'set_failover_chain') return { failover: await this.update(args) };
    return {
      ...this.settings(),
      runtimes: this.rt.runtimeList().filter((r) => !r.agent).map((r) => ({
        runtime: r.id, name: r.name, available: r.available, defaultModel: r.defaultModel?.model || null,
        models: r.models.map((m) => ({ value: m.value, name: m.displayName, efforts: m.efforts })),
      })),
    };
  }
}
