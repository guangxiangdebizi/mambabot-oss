import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { PERMISSION_MODES, catalogKey, runtimeId } from './runtimes.js';
import { TaskRunLog } from './task-runs.js';
import { SCHEDULED_TASK_TOOLS } from './scheduled-task-tools.js';
import { TODO_TOOLS, TODO_TOOL_NAMES, todoToolCall } from './todos.js';
import { PLANNER_TOOLS, PLANNER_TOOL_NAMES, plannerToolCall } from './local-planner.js';
import { localDate } from './planner.js';
import { UI_TOOLS, UI_TOOL_NAMES, uiToolCall } from './ui-mcp.js';
import { UiConfigError } from './ui-config.js';
import { BEHAVIOR_TOOLS, BEHAVIOR_TOOL_NAMES, behaviorToolCall } from './behavior.js';
import { FAILOVER_TOOLS, FAILOVER_TOOL_NAMES } from './failover-tools.js';
import { TAKEOVER_TOOLS, TAKEOVER_TOOL_NAMES } from './takeover-tools.js';
import { SNIPPET_TOOLS, SNIPPET_TOOL_NAMES, snippetToolCall } from './snippets.js';
import { APP_VERSION } from './version.js';
import { CLI_SETTINGS_TOOLS, CLI_SETTINGS_TOOL_NAMES, cliSettingsToolCall } from './cli-settings-mcp.js';
import { MISSING_TOOL } from './missing-tool.js';
import { projectToolsFor, PROJECT_TOOL_NAMES, projectToolCall } from './projects-mcp.js';
import { TEAM_TOOLS, TEAM_TOOL_NAMES, teamToolCall } from './team-mcp.js';
import { CONVERSATION_TOOL, CONVERSATION_TOOLS, conversationToolCall } from './conversation-read.js';
import {
  DEFAULT_STALL_TIMEOUT_SEC, DEFAULT_TASK_TIMEOUT_SEC,
  MAX_STALL_TIMEOUT_SEC, MAX_TASK_TIMEOUT_SEC,
  MIN_STALL_TIMEOUT_SEC, MIN_TASK_TIMEOUT_SEC,
} from './run-watchdog.js';

// Scheduled tasks owned by this app. Claude Code's own CronCreate lives only as long as one
// CLI process, and every web reply is its own short-lived process, so tasks are kept here:
// stored on disk, fired by this server, visible and editable in the page, and editable by
// Claude through the `assistant-tasks` MCP tools (each change is a normal approval card).

import { parseCron, describeCron, nextRun } from './task-cron.js';
import { children, eventKind, followSuccess, retryWaiting, renderPrompt, workflowFields, workflowSnapshot } from './task-workflow.js';
import { deliverHook, hookChange } from './task-webhooks.js';
import { checkFallback, cleanFallback } from './task-fallback.js';
export { parseCron, describeCron, nextRun };

/* ---------------- store + scheduler ---------------- */

const MAX_TASKS = 50;
const TICK_MS = 20 * 1000;
const LEGACY_DEFAULT_TIMEOUT_SEC = 600; // the only timeout before v0.25 (see load())
const LATE_GIVE_UP_MS = 30 * 60 * 1000;
const clipStr = (v, n) => String(v ?? '').trim().slice(0, n);

export class TaskScheduler {
  /**
   * @param fire async (task) => { conversationId }  starts one run; throws a user-facing message if it cannot
   */
  constructor({ cfg, log = console, now = () => new Date() }) {
    Object.assign(this, { cfg, log, now });
    this.path = join(cfg.dataDir, 'tasks.json');
    this.tasks = [];
    this.hookPath = join(cfg.dataDir, 'task-webhooks.json');
    this.hooks = {};
    this.deliver = deliverHook;
    this.writes = Promise.resolve();
    this.fire = null;
    this.validateModel = null;
    this.timer = null;
    this.firing = new Set();
    this.missed = []; // times that passed too long ago while the service was down
    this.waiting = []; // handovers a full server put off (task-workflow.js)
    this.onChange = null;
    this.runLog = new TaskRunLog(cfg.dataDir);
    this.projectExists = null;
    this.onTaskSettled = null;
  }

  async load() {
    await this.runLog.load();
    this.hooks = await readJson(this.hookPath, {});
    const saved = await readJson(this.path, { tasks: [] });
    this.tasks = Array.isArray(saved.tasks) ? saved.tasks : [];
    this.waiting = Array.isArray(saved.waiting) ? saved.waiting : [];
    const now = this.now();
    for (const t of this.tasks) {
      t.projectId ??= null;
      // Before the stall watchdog, create() wrote the old 600 s default into every task, so a
      // 600 there is the default rather than a choice: such tasks move to the new defaults.
      if (t.stallTimeoutSec === undefined) {
        if (t.timeoutSec === LEGACY_DEFAULT_TIMEOUT_SEC) delete t.timeoutSec;
        t.stallTimeoutSec = DEFAULT_STALL_TIMEOUT_SEC;
      }
      if (this.missingProject(t)) t.enabled = false;
      if (eventKind(t.scheduleKind)) { t.nextRunAt = null; continue; }
      if (t.enabled && this.dueWhileAway(t, now)) continue; // its time came while the service was down: tick() runs it
      if (t.scheduleKind === 'once') {
        t.nextRunAt = t.enabled && t.runAt && Date.parse(t.runAt) > now.getTime() ? t.runAt : null;
      } else {
        try { t.nextRunAt = t.enabled ? nextRun(t.cron, now)?.toISOString() ?? null : null; } catch { t.nextRunAt = null; }
      }
    }
    await this.save();
  }

  /**
   * Whether a time of `t` passed while the service was down and is still worth running, which is
   * as long as tick() keeps trying. One too old is noted, to be told by start().
   */
  dueWhileAway(t, now) {
    const due = Date.parse(t.nextRunAt || '');
    if (!(due <= now.getTime())) return false;
    // Started, and the service went down before the next time was saved.
    if (this.runLog.runs.some((r) => r.taskId === t.id && r.trigger === 'cron' && Date.parse(r.startedAt) >= due)) {
      if (t.scheduleKind === 'once') t.enabled = false;
      return false;
    }
    if (now.getTime() - due < LATE_GIVE_UP_MS) return true;
    this.missed.push({ task: t, at: t.nextRunAt });
    if (t.scheduleKind === 'once') t.enabled = false;
    return false;
  }

  /**
   * Closes the records of runs whose reply is gone: the service was ended while they ran and could
   * not go on with them. `outcomeOf(record)` gives the reply's own { status, error, output }, or
   * null while it still runs.
   */
  async settleLeftovers(outcomeOf) {
    for (const rec of this.runLog.runs.filter((r) => r.status === 'running')) {
      const outcome = outcomeOf(rec);
      if (outcome) await this.recordRunResult(rec.taskId, rec.runId, outcome);
    }
  }

  start() {
    for (const { task, at } of this.missed.splice(0)) {
      const error = `服务停机，错过了 ${new Date(at).toLocaleString('zh-CN', { hour12: false })} 这一次`;
      Object.assign(task, { lastRunAt: at, lastStatus: 'failed', lastError: error });
      this.runLog.recordImmediateFailure({ taskId: task.id, trigger: 'cron', error });
      this.save().catch(() => {});
      this.onTaskSettled?.(task, { status: 'error', error, conversationId: null });
    }
    this.timer = setInterval(() => this.tick().catch((err) => this.log.warn('定时任务检查失败', err.message)), TICK_MS);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  save() {
    this.onChange?.();
    this.writes = this.writes.catch(() => {}).then(() => writeJsonAtomic(this.path, { tasks: this.tasks, ...(this.waiting.length ? { waiting: this.waiting } : {}) }));
    return this.writes;
  }

  saveHooks() {
    this.writes = this.writes.catch(() => {}).then(() => writeJsonAtomic(this.hookPath, this.hooks));
    return this.writes;
  }

  async configureHook(id, body) {
    const task = this.get(id);
    if (!task) throw new Error('定时任务不存在');
    const { config, token } = hookChange(task, this.hooks[id], body);
    if (Object.keys(config).length) this.hooks[id] = config;
    else delete this.hooks[id];
    await this.saveHooks();
    this.onChange?.();
    return { token, ...this.hookInfo(id) };
  }

  hookInfo(id) {
    const h = this.hooks[id];
    return { hasKey: Boolean(h?.hash), webhookHost: h?.url ? new URL(h.url).hostname : null };
  }

  missingProject(task) {
    return Boolean(task.projectId && this.projectExists && !this.projectExists(task.projectId));
  }

  list(projectId = undefined) {
    return this.tasks.filter((t) => projectId === undefined || (t.projectId ?? null) === projectId).map((t) => ({
      ...t,
      timeoutSec: t.timeoutSec ?? DEFAULT_TASK_TIMEOUT_SEC,
      stallTimeoutSec: t.stallTimeoutSec ?? DEFAULT_STALL_TIMEOUT_SEC,
      ...(this.missingProject(t) ? { missingProject: true } : {}),
      ...this.hookInfo(t.id),
      scheduleText: t.scheduleKind === 'after' ? '接力 · ' + (this.get(t.afterTaskId)?.name || '上游已失效')
        : t.scheduleKind === 'webhook' ? 'Webhook · 外部触发' : t.scheduleKind === 'once' ? `一次性 · ${t.runAt || ''}` : describeCron(t.cron),
      stats: this.runLog.statsForTask(t.id),
    }));
  }

  runsFor(id, limit = 20) {
    return this.runLog.listForTask(id, limit);
  }

  get(id) {
    return this.tasks.find((t) => t.id === id) || null;
  }

  /** Validates and normalises user or Claude input; throws a user-facing message. */
  clean(input, existing = null) {
    const out = {};
    if (!existing || input.name !== undefined) {
      out.name = clipStr(input.name, 60);
      if (!out.name) throw new Error('任务名称不能为空');
    }
    if (!existing || input.prompt !== undefined) {
      out.prompt = clipStr(input.prompt, 8000);
      if (!out.prompt) throw new Error('要执行的指令不能为空');
    }
    const kind = input.scheduleKind ?? existing?.scheduleKind ?? 'cron';
    if (!['cron', 'once', 'after', 'webhook'].includes(kind)) throw new Error('不支持的触发方式');
    if (kind === 'cron' && input.runAt != null) throw new Error('指定单次时间时请使用 scheduleKind=once');
    if (kind === 'once' && input.cron) throw new Error('单次任务不能同时指定 cron');
    if (input.scheduleKind !== undefined) out.scheduleKind = kind;
    if (eventKind(kind)) {
      if (input.cron || input.runAt) throw new Error('事件触发不能指定定时时间');
      out.cron = '';
      out.runAt = null;
    } else if (kind === 'once') {
      if (!existing || input.runAt !== undefined || input.scheduleKind === 'once') {
        const value = String(input.runAt ?? existing?.runAt ?? '');
        const ts = Date.parse(value);
        if (!Number.isFinite(ts)) throw new Error('一次性任务需要有效的执行时间');
        if (/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value)) {
          const d = new Date(ts);
          const clock = [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()];
          if (clock.some((x, i) => x !== Number(value.split(/[-T:]/)[i]))) throw new Error('服务器时区不存在这个时刻，请重新选择');
        }
        out.runAt = new Date(ts).toISOString();
        if (ts <= this.now().getTime() && out.runAt !== existing?.runAt) throw new Error('单次执行时间必须晚于当前时间');
      }
      out.cron = '';
    } else if (!existing || input.cron !== undefined || input.scheduleKind === 'cron') {
      out.cron = String(input.cron ?? existing?.cron ?? '').trim().replace(/\s+/g, ' ');
      parseCron(out.cron);
      if (!nextRun(out.cron, this.now())) throw new Error('这个时间表达式永远不会触发');
      if (input.scheduleKind === 'cron') out.runAt = null;
    }
    if (input.projectId !== undefined) {
      if (input.projectId !== null && (typeof input.projectId !== 'string' || !input.projectId.trim())) {
        throw new Error('请选择工作空间，或使用 null 指定全局');
      }
      const pid = input.projectId?.trim() ?? null;
      if (pid && this.projectExists && !this.projectExists(pid)) throw new Error('指定的项目不存在');
      out.projectId = pid;
    }
    workflowFields(this.tasks, input, existing, out);
    if (input.permissionMode !== undefined) {
      const pm = input.permissionMode ? String(input.permissionMode) : 'inherit';
      if (pm !== 'inherit' && !PERMISSION_MODES.includes(pm)) throw new Error('不支持的任务权限模式');
      out.permissionMode = pm;
    }
    if (input.timeoutSec !== undefined) {
      const sec = Math.round(Number(input.timeoutSec));
      if (!Number.isFinite(sec) || sec < MIN_TASK_TIMEOUT_SEC || sec > MAX_TASK_TIMEOUT_SEC) {
        throw new Error(`任务最长运行上限需在 ${MIN_TASK_TIMEOUT_SEC}–${MAX_TASK_TIMEOUT_SEC} 秒之间`);
      }
      out.timeoutSec = sec;
    }
    if (input.stallTimeoutSec !== undefined) {
      const sec = Math.round(Number(input.stallTimeoutSec));
      if (!Number.isFinite(sec) || (sec !== 0 && (sec < MIN_STALL_TIMEOUT_SEC || sec > MAX_STALL_TIMEOUT_SEC))) {
        throw new Error(`无响应超时需为 0（关闭）或在 ${MIN_STALL_TIMEOUT_SEC}–${MAX_STALL_TIMEOUT_SEC} 秒之间`);
      }
      out.stallTimeoutSec = sec;
    }
    if (input.notifyMode !== undefined) {
      const nm = String(input.notifyMode);
      if (!['always', 'on_error', 'never'].includes(nm)) throw new Error('不支持的通知策略');
      out.notifyMode = nm;
    }
    if (input.enabled !== undefined) out.enabled = Boolean(input.enabled);
    // The task's own service and account (runtimes.js): kept when the owner switches defaults.
    if (input.runtime !== undefined && input.runtime !== null) {
      const rt = this.resolveRuntime ? this.resolveRuntime(input.runtime) : null;
      if (!rt) throw new Error('没有这个 AI 服务或账号');
      // `machine` only for a service on another computer; a local one clears it.
      Object.assign(out, { machine: undefined }, rt);
    }
    // Model and effort can change independently; null means "the service's default".
    if (input.model !== undefined) out.model = input.model ? String(input.model) : null;
    if (input.effort !== undefined) out.effort = input.effort ? String(input.effort) : null;
    if (out.model !== undefined || out.effort !== undefined || out.provider !== undefined) {
      const provider = out.provider ?? existing?.provider ?? null;
      const machine = out.provider !== undefined ? out.machine ?? null : existing?.machine ?? null;
      const account = out.provider !== undefined ? out.account ?? null : existing?.account ?? null;
      const key = catalogKey({ provider, account, machine });
      let model = out.model !== undefined ? out.model : existing?.model ?? null;
      const effort = out.effort !== undefined ? out.effort : existing?.effort ?? null;
      // Another service without a model named: the old one belongs to the old service.
      const moved = out.provider !== undefined && (out.provider !== existing?.provider || machine !== (existing?.machine ?? null)
        || (provider === 'codex' && account !== (existing?.account ?? null)));
      if (input.model === undefined && model && moved) {
        model = null;
        out.model = null;
      }
      try {
        this.validateModel?.(model, effort, key);
      } catch (err) {
        // A new model that lacks the old effort level: drop the stale level instead of failing.
        if (input.effort !== undefined || !effort) throw err;
        out.effort = null;
        this.validateModel?.(model, null, key);
      }
    }
    if (input.target !== undefined) {
      out.target = input.target === 'same' ? 'same' : 'new';
    }
    if (input.fallback !== undefined) out.fallback = cleanFallback(input.fallback, this);
    checkFallback(out, existing);
    return out;
  }

  /** @param origin  runtime id used when the input names none (the chat that asked, else the default) */
  async create(input, createdBy = 'owner', origin = null) {
    if (this.tasks.length >= MAX_TASKS) throw new Error(`最多 ${MAX_TASKS} 个定时任务`);
    const fields = this.clean({ ...input, runtime: input.runtime ?? origin ?? this.defaultRuntime?.() ?? null });
    const now = this.now().toISOString();
    const task = {
      id: randomUUID(), name: fields.name, prompt: fields.prompt,
      dynamicPrompt: fields.dynamicPrompt ?? false, variables: fields.variables || {}, afterTaskId: fields.afterTaskId,
      scheduleKind: fields.scheduleKind || 'cron', cron: fields.cron || '', runAt: fields.runAt || null,
      enabled: fields.enabled ?? true, provider: fields.provider ?? 'claude', account: fields.account ?? null,
      ...(fields.machine ? { machine: fields.machine } : {}),
      model: fields.model ?? null, effort: fields.effort ?? null,
      projectId: fields.projectId ?? null, permissionMode: fields.permissionMode ?? 'inherit',
      timeoutSec: fields.timeoutSec ?? DEFAULT_TASK_TIMEOUT_SEC,
      stallTimeoutSec: fields.stallTimeoutSec ?? DEFAULT_STALL_TIMEOUT_SEC,
      notifyMode: fields.notifyMode ?? 'on_error',
      fallback: fields.fallback ?? null, target: fields.target ?? 'new', conversationId: null, createdBy, createdAt: now, updatedAt: now,
      lastRunAt: null, lastStatus: null, lastError: null, lastConversationId: null, nextRunAt: null,
    };
    task.nextRunAt = !task.enabled || eventKind(task.scheduleKind) ? null : (task.scheduleKind === 'once' ? task.runAt : nextRun(task.cron, this.now()).toISOString());
    this.tasks.push(task);
    await this.save();
    return task;
  }

  async update(id, input, by = 'owner') {
    const task = this.get(id);
    if (!task) throw new Error('定时任务不存在');
    if (input.ifUpdatedAt !== undefined && input.ifUpdatedAt !== task.updatedAt) throw new Error('此任务已在其他窗口修改，请返回详情重新编辑');
    if (this.firing.has(id)) throw new Error('任务正在启动，请稍后再修改');
    const change = this.clean(input, task);
    if (change.enabled && change.projectId === undefined && this.missingProject(task)) throw new Error('原工作空间已不存在，请重新选择');
    if ((change.projectId !== undefined && change.projectId !== task.projectId)
        || (change.target !== undefined && change.target !== task.target)) {
      change.conversationId = null;
    }
    if (this.hooks[id] && change.projectId !== undefined && change.projectId !== task.projectId) {
      throw new Error('请先断开此任务的 Webhook，再更换工作空间');
    }
    if (this.hooks[id]?.hash && change.scheduleKind && change.scheduleKind !== 'webhook') {
      throw new Error('请先在任务详情撤销外部触发密钥');
    }
    Object.assign(task, change, { updatedAt: this.now().toISOString(), updatedBy: by });
    task.nextRunAt = !task.enabled || eventKind(task.scheduleKind) ? null : (task.scheduleKind === 'once' ? task.runAt : nextRun(task.cron, this.now()).toISOString());
    await this.save();
    return task;
  }

  /**
   * Tasks from before runtimes: their service follows from their model (a Codex model means
   * Codex), and a task that followed the default keeps the service that is the default now.
   */
  async migrate(infer) {
    let changed = false;
    for (const t of this.tasks) {
      const rt = t.provider ? null : infer(t);
      if (!rt) continue;
      Object.assign(t, rt);
      changed = true;
    }
    if (changed) await this.save();
    return changed;
  }

  async remove(id) {
    if (this.firing.has(id)) throw new Error('任务正在启动，请稍后再删除');
    if (children(this.tasks, id).length) throw new Error('请先解除下游任务的接力');
    const hadHook = Boolean(this.hooks[id]);
    delete this.hooks[id];
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.id !== id);
    if (this.tasks.length === before) throw new Error('定时任务不存在');
    await this.save();
    if (hadHook) await this.saveHooks();
  }

  async runNow(id, input) {
    const task = this.get(id);
    if (!task) throw new Error('定时任务不存在');
    return this.execute(task, { trigger: 'manual', input });
  }

  async execute(task, { trigger = 'cron', input, upstream, requestKey, mayWait = false } = {}) {
    const scheduled = trigger === 'cron';
    const snapshot = workflowSnapshot(this, task, { upstream, requestKey });
    const busy = this.firing.has(task.id);
    if (!busy) this.firing.add(task.id);
    try {
      if (busy) throw Object.assign(new Error('这个任务正在启动'), { retry: true });
      if (this.missingProject(task)) throw new Error('原工作空间已不存在，请重新选择');
      const prompt = renderPrompt(task, { trigger, input, upstream, now: this.now() });
      let registered = false;
      const onStarted = ({ runId, conversationId }) => {
        if (registered) return;
        registered = true;
        const startedAt = this.now().toISOString();
        Object.assign(task, { lastRunAt: startedAt, lastStatus: 'running', lastError: null, lastConversationId: conversationId });
        if (runId) this.runLog.recordStart({ runId, taskId: task.id, trigger, snapshot, startedAt, conversationId });
        if (task.target === 'same') task.conversationId = conversationId;
      };
      // Register before the conversation save yields to a fast CLI completion.
      const started = await this.fire({ ...task, prompt, onStarted });
      if (!registered) onStarted(started);
      if (scheduled) {
        if (task.scheduleKind === 'once') { task.enabled = false; task.nextRunAt = null; }
        else task.nextRunAt = nextRun(task.cron, this.now())?.toISOString() ?? null;
      }
      await this.save();
      return trigger === 'webhook' ? { runId: started.runId } : task;
    } catch (err) {
      if (!scheduled && !(mayWait && err.retry) && (!busy || trigger === 'after')) {
        Object.assign(task, { lastRunAt: this.now().toISOString(), lastStatus: 'failed', lastError: err.message });
        this.runLog.recordImmediateFailure({ taskId: task.id, trigger, error: err.message, parentRunId: upstream?.runId });
        await this.save();
      }
      throw err;
    } finally {
      if (!busy) this.firing.delete(task.id);
    }
  }

  async recordRunResult(taskId, runId, result = {}) {
    const { status, error = null, costUsd = null, tokens = null, output = '' } = result;
    const start = this.runLog.byRunId.get(runId);
    if (!start || start.taskId !== taskId || start.status !== 'running') return start;
    const rec = this.runLog.recordEnd(runId, { status, error, finishedAt: this.now().toISOString(), costUsd, tokens });
    const task = this.get(taskId);
    if (!task) return rec;
    const mapped = status === 'done' ? 'done' : (status === 'stopped' ? 'stopped' : 'failed');
    if (task.lastConversationId === rec.conversationId) {
      task.lastStatus = mapped;
      task.lastError = mapped === 'done' ? null : (error || (status === 'timeout' ? '运行超时' : '执行未完成'));
    }
    await this.save();
    this.onTaskSettled?.(task, rec);
    if (status === 'done') await followSuccess(this, task, rec, output);
    return rec;
  }

  /** Fires due tasks; a busy server delays a run, and gives up after 30 minutes. */
  async tick() {
    const now = this.now().getTime();
    await retryWaiting(this, now, LATE_GIVE_UP_MS);
    for (const task of this.tasks) {
      if (!task.enabled || !task.nextRunAt || Date.parse(task.nextRunAt) > now || this.firing.has(task.id)) continue;
      try {
        await this.execute(task);
        this.log.info(`定时任务已触发 task=${task.id}`);
      } catch (err) {
        if (now - Date.parse(task.nextRunAt) < LATE_GIVE_UP_MS && err.retry) continue;
        Object.assign(task, { lastRunAt: new Date(now).toISOString(), lastStatus: 'failed', lastError: err.message });
        this.runLog.recordImmediateFailure({ taskId: task.id, trigger: 'cron', error: err.message });
        if (task.scheduleKind === 'once') { task.enabled = false; task.nextRunAt = null; }
        else task.nextRunAt = nextRun(task.cron, this.now())?.toISOString() ?? null;
        await this.save();
        this.onTaskSettled?.(task, { status: 'error', error: err.message, conversationId: task.lastConversationId });
        this.log.warn(`定时任务失败 task=${task.id}: ${err.message}`);
      }
    }
  }
}

/* ---------------- MCP tools for Claude ---------------- */

export const TASK_SERVER = 'assistant-tasks';

const view = (t) => ({
  id: t.id, name: t.name, scheduleKind: t.scheduleKind || 'cron', cron: t.cron, runAt: t.runAt || null,
  dynamicPrompt: !!t.dynamicPrompt, variables: t.variables || {}, afterTaskId: t.afterTaskId || null,
  schedule: t.scheduleText || (eventKind(t.scheduleKind) ? t.scheduleKind : t.scheduleKind === 'once' ? `一次性 · ${t.runAt || ''}` : describeCron(t.cron)),
  prompt: t.prompt, enabled: t.enabled, projectId: t.projectId || null,
  permissionMode: t.permissionMode || 'inherit',
  timeoutSec: t.timeoutSec ?? DEFAULT_TASK_TIMEOUT_SEC,
  stallTimeoutSec: t.stallTimeoutSec ?? DEFAULT_STALL_TIMEOUT_SEC,
  notifyMode: t.notifyMode || 'on_error',
  runtime: runtimeId(t.provider || 'claude', t.account, t.machine), model: t.model, effort: t.effort, fallback: t.fallback || null, target: t.target, nextRunAt: t.nextRunAt, lastRunAt: t.lastRunAt,
  lastStatus: t.lastStatus, lastError: t.lastError, stats: t.stats || null,
});

const PREVIEW_CHARS = 300;
/** In a listing a long prompt is cut: every task's full text overflows a tool result. */
const brief = (task) => {
  const { prompt = '', ...rest } = view(task);
  return prompt.length <= PREVIEW_CHARS ? { ...rest, prompt }
    : { ...rest, promptPreview: prompt.slice(0, PREVIEW_CHARS), promptLength: prompt.length };
};

/** Minimal MCP (streamable HTTP, JSON responses) server exposing the task tools to one run. */
export class TaskMcp {
  /**
   * @param info () => ({ runtimes }) shown to the AI alongside the task list
   * @param runtimeOf (runId) => runtime id of the chat that runs the tool, the default for new tasks
   */
  constructor({ scheduler, info = () => ({}), runtimeOf = () => null }) {
    this.scheduler = scheduler;
    this.info = info;
    this.runtimeOf = runtimeOf;
    this.tokens = new Map();
  }

  serverFor(runId) {
    const token = randomBytes(32).toString('base64url');
    this.adopt(runId, token);
    return { type: 'http', url: `http://127.0.0.1:${this.scheduler.cfg.port}/internal/mcp/tasks`, headers: { Authorization: `Bearer ${token}` } };
  }

  adopt(runId, token) {
    this.tokens.set(createHash('sha256').update(token).digest('hex'), runId);
  }

  runEnded(runId) {
    this.extensions?.forgetRun?.(runId);
    this.missing?.forget(runId);
    for (const [hash, id] of this.tokens) if (id === runId) this.tokens.delete(hash);
  }

  authorized(req) {
    return this.runFor(req) !== null;
  }

  /** The run a request's token was issued to, or null. */
  runFor(req) {
    const m = String(req.headers.authorization || '').match(/^Bearer (\S+)$/);
    return (m && this.tokens.get(createHash('sha256').update(m[1]).digest('hex'))) || null;
  }

  async call(name, args = {}, runId = null) {
    const s = this.scheduler;
    switch (name) {
      case 'list_scheduled_tasks': {
        if (!args.id) return { tasks: s.list(args.projectId).map(brief), ...this.info(runId) };
        const one = s.list().find((t) => t.id === args.id);
        if (!one) throw new Error('定时任务不存在');
        return { task: view(one) };
      }
      case 'create_scheduled_task': return { created: view(await s.create(args, 'claude', this.runtimeOf(runId))) };
      case 'update_scheduled_task': {
        const { id, ...rest } = args;
        return { updated: view(await s.update(String(id || ''), rest, 'claude')) };
      }
      case 'delete_scheduled_task': await s.remove(String(args.id || '')); return { deleted: args.id };
      case 'run_scheduled_task': return { task: view(await s.runNow(String(args.id || ''), args.input)) };
      case 'list_task_runs': return { taskId: String(args.id || ''), runs: s.runsFor(String(args.id || ''), Number(args.limit) || 20) };
      default:
        if (this.missing && name === MISSING_TOOL) return this.missing.call(runId, args);
        if (name === 'read_project_skill' && this.extensions) return this.extensions.readSkill(runId, args.name);
        if (this.todos && TODO_TOOL_NAMES.has(name)) return todoToolCall(this.todos, name, args);
        if (this.planner?.enabled && PLANNER_TOOL_NAMES.has(name)) return plannerToolCall(this.planner, localDate, name, args);
        if (this.ui && UI_TOOL_NAMES.has(name)) return uiToolCall(this.ui, name, args);
        if (this.failover && FAILOVER_TOOL_NAMES.includes(name)) return this.failover.toolCall(name, args);
        if (this.takeover && TAKEOVER_TOOL_NAMES.includes(name)) return this.takeover.toolCall(name, args, runId);
        if (this.ui?.behavior && BEHAVIOR_TOOL_NAMES.has(name)) return behaviorToolCall(this.ui.behavior, name, args);
        if (this.snippets && SNIPPET_TOOL_NAMES.has(name)) return snippetToolCall(this.snippets, name, args);
        if (this.cliSettings && CLI_SETTINGS_TOOL_NAMES.has(name)) return cliSettingsToolCall(this.cliSettings, name, args);
        if (this.projects && PROJECT_TOOL_NAMES.has(name)) return projectToolCall(this.projects, name, args, runId);
        if (this.team && TEAM_TOOL_NAMES.has(name)) return teamToolCall(this.team, name, args, runId);
        if (this.conversations && name === CONVERSATION_TOOL) return conversationToolCall(this.conversations, args);
        if (this.memory && this.memory.mcpToolNames().has(name)) {
          return this.memory.mcpCall(name, args, this.runtimeOf(runId));
        }
        throw new Error(`未知工具 ${name}`);
    }
  }

  /** Returns [status, body|null] for one JSON-RPC message. */
  async handle(msg, runId = null) {
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    if (msg.id === undefined || msg.id === null) return [202, null];
    switch (msg.method) {
      case 'initialize':
        return [200, reply({
          protocolVersion: msg.params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: TASK_SERVER, version: APP_VERSION },
          instructions: '所有者在 MambaBot 网页里的定时任务、待办清单、工作空间管理、实时界面布局定制、本机习惯洞察与共享协作记忆工具。定时任务用 *_scheduled_task（勿用 CronCreate/crontab）；待办用 *_todo；工作空间（项目）用 list_projects / create_project / update_project；共享项目里给成员认领的任务用 project_team / update_project_team_task；任何界面控件摆位、排序、隐藏、分端显示、展示条件与全局偏好定制，必须使用实时运行时工具 get_platform_capabilities / get_ui_config / edit_ui_layout / update_ui_config / undo_ui_config / reset_ui_config（毫秒级 SSE 实时生效且支持一键撤销，严禁改为编辑网页源码）；本机习惯洞察用 get_behavior_insights / acknowledge_behavior_suggestion；「额度用完时自动换用」（额度用完、登录失效或电脑连不上时换下一个 AI 服务继续）用 get_failover_chain / set_failover_chain；所有者说「把这段存成模板」时用 save_prompt_template 存为常用 Prompt 模板（list_prompt_templates / delete_prompt_template 查看与删除）；各 AI CLI 自己的设置（自动压缩、压缩时机、默认推理强度等）用 get_cli_settings / set_cli_setting；所有者给出对话链接（…/#<id>）或要参考另一个对话时用 read_conversation。',
        })];
      case 'ping': return [200, reply({})];
      case 'tools/list': return [200, reply({ tools: [
        ...SCHEDULED_TASK_TOOLS, ...(this.todos ? TODO_TOOLS : []), ...(this.planner?.enabled ? PLANNER_TOOLS : []),
        ...(this.ui ? UI_TOOLS : []), ...(this.failover ? FAILOVER_TOOLS : []), ...(this.takeover ? TAKEOVER_TOOLS : []),
        ...(this.ui?.behavior ? BEHAVIOR_TOOLS : []), ...(this.memory ? this.memory.mcpTools() : []), ...(this.snippets ? SNIPPET_TOOLS : []),
        ...(this.cliSettings ? CLI_SETTINGS_TOOLS : []),
        ...projectToolsFor(this.projects, runId), ...(this.team ? TEAM_TOOLS : []),
        ...(this.conversations ? CONVERSATION_TOOLS : []),
        ...(this.extensions?.skillTools?.(runId) || []), ...(await this.missing?.toolsFor(runId) || []),
      ] })];
      case 'tools/call':
        try {
          const out = await this.call(msg.params?.name, msg.params?.arguments || {}, runId);
          return [200, reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] })];
        } catch (err) {
          const text = err instanceof UiConfigError && err.extra?.code
            ? JSON.stringify({ ok: false, message: err.message, ...err.extra }, null, 2)
            : err.message;
          return [200, reply({ content: [{ type: 'text', text }], isError: true })];
        }
      default: return [200, fail(-32601, `不支持的方法 ${msg.method}`)];
    }
  }
}
