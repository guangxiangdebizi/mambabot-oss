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
import { SNIPPET_TOOLS, SNIPPET_TOOL_NAMES, snippetToolCall } from './snippets.js';
import { APP_VERSION } from './version.js';
import { CLI_SETTINGS_TOOLS, CLI_SETTINGS_TOOL_NAMES, cliSettingsToolCall } from './cli-settings-mcp.js';
import { projectToolsFor, PROJECT_TOOL_NAMES, projectToolCall } from './projects-mcp.js';
import {
  DEFAULT_STALL_TIMEOUT_SEC, DEFAULT_TASK_TIMEOUT_SEC,
  MAX_STALL_TIMEOUT_SEC, MAX_TASK_TIMEOUT_SEC,
  MIN_STALL_TIMEOUT_SEC, MIN_TASK_TIMEOUT_SEC,
} from './run-watchdog.js';

// Scheduled tasks owned by this app. Claude Code's own CronCreate lives only as long as one
// CLI process, and every web reply is its own short-lived process, so tasks are kept here:
// stored on disk, fired by this server, visible and editable in the page, and editable by
// Claude through the `assistant-tasks` MCP tools (each change is a normal approval card).

/* ---------------- cron ---------------- */

const FIELDS = [
  { name: '分钟', min: 0, max: 59 },
  { name: '小时', min: 0, max: 23 },
  { name: '日', min: 1, max: 31 },
  { name: '月', min: 1, max: 12 },
  { name: '星期', min: 0, max: 7 },
];

function parseField(src, { name, min, max }) {
  const set = new Set();
  for (const part of src.split(',')) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) throw new Error(`${name}字段格式不正确：${part}`);
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-').map(Number);
      lo = a;
      hi = b ?? (m[2] ? max : a);
    }
    const step = m[2] ? Number(m[2]) : 1;
    if (lo < min || hi > max || lo > hi || step < 1) throw new Error(`${name}字段超出范围：${part}`);
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return set;
}

/** Standard 5-field cron in server local time. Day-of-month and day-of-week OR when both set. */
export function parseCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('时间表达式需要 5 段：分 时 日 月 星期');
  const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, FIELDS[i]));
  if (dow.has(7)) dow.add(0);
  return { minute, hour, dom, month, dow, domAny: parts[2] === '*', dowAny: parts[4] === '*' };
}

function dayMatches(c, d) {
  const domOk = c.dom.has(d.getDate());
  const dowOk = c.dow.has(d.getDay());
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dowOk;
  if (c.dowAny) return domOk;
  return domOk || dowOk;
}

/** First matching minute strictly after `from`, or null if none within ~4 years. */
export function nextRun(expr, from = new Date()) {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = from.getTime() + 4 * 366 * 24 * 3600 * 1000;
  while (d.getTime() <= limit) {
    if (!c.month.has(d.getMonth() + 1)) { d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); continue; }
    if (!dayMatches(c, d)) { d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); continue; }
    if (!c.hour.has(d.getHours())) { d.setHours(d.getHours() + 1, 0, 0, 0); continue; }
    if (!c.minute.has(d.getMinutes())) { d.setMinutes(d.getMinutes() + 1, 0, 0); continue; }
    return d;
  }
  return null;
}

const pad = (n) => String(n).padStart(2, '0');
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** Short Chinese description for the common shapes; falls back to the expression. */
export function describeCron(expr) {
  const p = String(expr).trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [mi, h, dom, mon, dow] = p;
  const simple = (s) => /^\d+$/.test(s);
  const every = mi.match(/^\*\/(\d+)$/);
  if (every && h === '*' && dom === '*' && mon === '*' && dow === '*') return `每 ${every[1]} 分钟`;
  const everyH = h.match(/^\*\/(\d+)$/);
  if (simple(mi) && everyH && dom === '*' && mon === '*' && dow === '*') return `每 ${everyH[1]} 小时（第 ${mi} 分）`;
  if (simple(mi) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `每小时第 ${mi} 分`;
  if (simple(mi) && simple(h) && mon === '*') {
    const t = `${pad(h)}:${pad(mi)}`;
    if (dom === '*' && dow === '*') return `每天 ${t}`;
    if (dom === '*' && dow === '1-5') return `工作日 ${t}`;
    if (dom === '*' && /^[0-7](,[0-7])*$/.test(dow)) return `每${[...new Set(dow.split(',').map((x) => WEEK[Number(x) % 7]))].join('、')} ${t}`;
    if (simple(dom) && dow === '*') return `每月 ${dom} 日 ${t}`;
  }
  return `cron: ${expr}`;
}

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
    this.fire = null;
    this.validateModel = null;
    this.timer = null;
    this.firing = new Set();
    this.onChange = null;
    this.runLog = new TaskRunLog(cfg.dataDir);
    this.projectExists = null;
    this.onTaskSettled = null;
  }

  async load() {
    await this.runLog.load();
    const saved = await readJson(this.path, { tasks: [] });
    this.tasks = Array.isArray(saved.tasks) ? saved.tasks : [];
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
      if (t.scheduleKind === 'once') {
        t.nextRunAt = t.enabled && t.runAt && Date.parse(t.runAt) > now.getTime() ? t.runAt : null;
      } else {
        try { t.nextRunAt = t.enabled ? nextRun(t.cron, now)?.toISOString() ?? null : null; } catch { t.nextRunAt = null; }
      }
    }
    await this.save();
  }

  start() {
    this.timer = setInterval(() => this.tick().catch((err) => this.log.warn('定时任务检查失败', err.message)), TICK_MS);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  save() {
    this.onChange?.();
    return writeJsonAtomic(this.path, { tasks: this.tasks });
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
      scheduleText: t.scheduleKind === 'once' ? `一次性 · ${t.runAt || ''}` : describeCron(t.cron),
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
    if (!['cron', 'once'].includes(kind)) throw new Error('不支持的触发方式');
    if (kind === 'cron' && input.runAt != null) throw new Error('指定单次时间时请使用 scheduleKind=once');
    if (kind === 'once' && input.cron) throw new Error('单次任务不能同时指定 cron');
    if (input.scheduleKind !== undefined) out.scheduleKind = kind === 'once' ? 'once' : 'cron';
    if (kind === 'once') {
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
    return out;
  }

  /** @param origin  runtime id used when the input names none (the chat that asked, else the default) */
  async create(input, createdBy = 'owner', origin = null) {
    if (this.tasks.length >= MAX_TASKS) throw new Error(`最多 ${MAX_TASKS} 个定时任务`);
    const fields = this.clean({ ...input, runtime: input.runtime ?? origin ?? this.defaultRuntime?.() ?? null });
    const now = this.now().toISOString();
    const task = {
      id: randomUUID(), name: fields.name, prompt: fields.prompt,
      scheduleKind: fields.scheduleKind || 'cron', cron: fields.cron || '', runAt: fields.runAt || null,
      enabled: fields.enabled ?? true, provider: fields.provider ?? 'claude', account: fields.account ?? null,
      ...(fields.machine ? { machine: fields.machine } : {}),
      model: fields.model ?? null, effort: fields.effort ?? null,
      projectId: fields.projectId ?? null, permissionMode: fields.permissionMode ?? 'inherit',
      timeoutSec: fields.timeoutSec ?? DEFAULT_TASK_TIMEOUT_SEC,
      stallTimeoutSec: fields.stallTimeoutSec ?? DEFAULT_STALL_TIMEOUT_SEC,
      notifyMode: fields.notifyMode ?? 'on_error',
      target: fields.target ?? 'new', conversationId: null, createdBy, createdAt: now, updatedAt: now,
      lastRunAt: null, lastStatus: null, lastError: null, lastConversationId: null, nextRunAt: null,
    };
    task.nextRunAt = !task.enabled ? null : (task.scheduleKind === 'once' ? task.runAt : nextRun(task.cron, this.now()).toISOString());
    this.tasks.push(task);
    await this.save();
    return task;
  }

  async update(id, input, by = 'owner') {
    const task = this.get(id);
    if (!task) throw new Error('定时任务不存在');
    if (input.ifUpdatedAt !== undefined && input.ifUpdatedAt !== task.updatedAt) throw new Error('此任务已在其他窗口修改，请返回详情重新编辑');
    const change = this.clean(input, task);
    if (change.enabled && change.projectId === undefined && this.missingProject(task)) throw new Error('原工作空间已不存在，请重新选择');
    if ((change.projectId !== undefined && change.projectId !== task.projectId)
        || (change.target !== undefined && change.target !== task.target)) {
      if (this.firing.has(id)) throw new Error('任务正在启动，请稍后再修改归属或目标');
      change.conversationId = null;
    }
    Object.assign(task, change, { updatedAt: this.now().toISOString(), updatedBy: by });
    task.nextRunAt = !task.enabled ? null : (task.scheduleKind === 'once' ? task.runAt : nextRun(task.cron, this.now()).toISOString());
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
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.id !== id);
    if (this.tasks.length === before) throw new Error('定时任务不存在');
    await this.save();
  }

  async runNow(id) {
    const task = this.get(id);
    if (!task) throw new Error('定时任务不存在');
    return this.execute(task, { manual: true });
  }

  async execute(task, { manual = false } = {}) {
    if (this.missingProject(task)) throw new Error('原工作空间已不存在，请重新选择');
    if (this.firing.has(task.id)) throw new Error('这个任务正在启动');
    this.firing.add(task.id);
    try {
      const started = await this.fire(task);
      const nowIso = this.now().toISOString();
      Object.assign(task, { lastRunAt: nowIso, lastStatus: 'running', lastError: null, lastConversationId: started.conversationId });
      if (started.runId) {
        this.runLog.recordStart({
          runId: started.runId, taskId: task.id, trigger: manual ? 'manual' : 'cron',
          startedAt: nowIso, conversationId: started.conversationId,
        });
      }
      if (task.target === 'same') task.conversationId = started.conversationId;
      if (!manual) {
        if (task.scheduleKind === 'once') { task.enabled = false; task.nextRunAt = null; }
        else task.nextRunAt = nextRun(task.cron, this.now())?.toISOString() ?? null;
      }
      await this.save();
      return task;
    } catch (err) {
      if (manual) {
        Object.assign(task, { lastRunAt: this.now().toISOString(), lastStatus: 'failed', lastError: err.message });
        this.runLog.recordImmediateFailure({ taskId: task.id, trigger: 'manual', error: err.message });
        await this.save();
      }
      throw err;
    } finally {
      this.firing.delete(task.id);
    }
  }

  /** Called when a scheduled task's CLI run settles so lastStatus reflects real outcome. */
  async recordRunResult(taskId, runId, { status, error = null, costUsd = null, tokens = null } = {}) {
    const rec = this.runLog.recordEnd(runId, { status, error, finishedAt: this.now().toISOString(), costUsd, tokens });
    const task = this.get(taskId);
    if (!task) return rec;
    const mapped = status === 'done' ? 'done' : (status === 'stopped' ? 'stopped' : 'failed');
    task.lastStatus = mapped;
    task.lastError = mapped === 'done' ? null : (error || (status === 'timeout' ? '运行超时' : '执行未完成'));
    await this.save();
    this.onTaskSettled?.(task, rec || { status, error, conversationId: task.lastConversationId });
    return rec;
  }

  /** Fires due tasks; a busy server delays a run, and gives up after 30 minutes. */
  async tick() {
    const now = this.now().getTime();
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
  schedule: t.scheduleKind === 'once' ? `一次性 · ${t.runAt || ''}` : describeCron(t.cron),
  prompt: t.prompt, enabled: t.enabled, projectId: t.projectId || null,
  permissionMode: t.permissionMode || 'inherit',
  timeoutSec: t.timeoutSec ?? DEFAULT_TASK_TIMEOUT_SEC,
  stallTimeoutSec: t.stallTimeoutSec ?? DEFAULT_STALL_TIMEOUT_SEC,
  notifyMode: t.notifyMode || 'on_error',
  runtime: runtimeId(t.provider || 'claude', t.account, t.machine), model: t.model, effort: t.effort, target: t.target, nextRunAt: t.nextRunAt, lastRunAt: t.lastRunAt,
  lastStatus: t.lastStatus, lastError: t.lastError, stats: t.stats || null,
});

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
      case 'list_scheduled_tasks': return { tasks: s.list(args.projectId).map(view), ...this.info(runId) };
      case 'create_scheduled_task': return { created: view(await s.create(args, 'claude', this.runtimeOf(runId))) };
      case 'update_scheduled_task': {
        const { id, ...rest } = args;
        return { updated: view(await s.update(String(id || ''), rest, 'claude')) };
      }
      case 'delete_scheduled_task': await s.remove(String(args.id || '')); return { deleted: args.id };
      case 'run_scheduled_task': return { task: view(await s.runNow(String(args.id || ''))) };
      case 'list_task_runs': return { taskId: String(args.id || ''), runs: s.runsFor(String(args.id || ''), Number(args.limit) || 20) };
      default:
        if (name === 'read_project_skill' && this.extensions) return this.extensions.readSkill(runId, args.name);
        if (this.todos && TODO_TOOL_NAMES.has(name)) return todoToolCall(this.todos, name, args);
        if (this.planner?.enabled && PLANNER_TOOL_NAMES.has(name)) return plannerToolCall(this.planner, localDate, name, args);
        if (this.ui && UI_TOOL_NAMES.has(name)) return uiToolCall(this.ui, name, args);
        if (this.failover && FAILOVER_TOOL_NAMES.includes(name)) return this.failover.toolCall(name, args);
        if (this.ui?.behavior && BEHAVIOR_TOOL_NAMES.has(name)) return behaviorToolCall(this.ui.behavior, name, args);
        if (this.snippets && SNIPPET_TOOL_NAMES.has(name)) return snippetToolCall(this.snippets, name, args);
        if (this.cliSettings && CLI_SETTINGS_TOOL_NAMES.has(name)) return cliSettingsToolCall(this.cliSettings, name, args);
        if (this.projects && PROJECT_TOOL_NAMES.has(name)) return projectToolCall(this.projects, name, args, runId);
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
          instructions: '所有者在 MambaBot 网页里的定时任务、待办清单、工作空间管理、实时界面布局定制、本机习惯洞察与共享协作记忆工具。定时任务用 *_scheduled_task（勿用 CronCreate/crontab）；待办用 *_todo；工作空间（项目）用 list_projects / create_project / update_project；任何界面控件摆位、排序、隐藏、分端显示、展示条件与全局偏好定制，必须使用实时运行时工具 get_platform_capabilities / get_ui_config / edit_ui_layout / update_ui_config / undo_ui_config / reset_ui_config（毫秒级 SSE 实时生效且支持一键撤销，严禁改为编辑网页源码）；本机习惯洞察用 get_behavior_insights / acknowledge_behavior_suggestion；「额度用完时自动换用」（额度用完、登录失效或电脑连不上时换下一个 AI 服务继续）用 get_failover_chain / set_failover_chain；所有者说「把这段存成模板」时用 save_prompt_template 存为常用 Prompt 模板（list_prompt_templates / delete_prompt_template 查看与删除）；各 AI CLI 自己的设置（自动压缩、压缩时机、默认推理强度等）用 get_cli_settings / set_cli_setting。',
        })];
      case 'ping': return [200, reply({})];
      case 'tools/list': return [200, reply({ tools: [
        ...SCHEDULED_TASK_TOOLS, ...(this.todos ? TODO_TOOLS : []), ...(this.planner?.enabled ? PLANNER_TOOLS : []),
        ...(this.ui ? UI_TOOLS : []), ...(this.failover ? FAILOVER_TOOLS : []),
        ...(this.ui?.behavior ? BEHAVIOR_TOOLS : []), ...(this.memory ? this.memory.mcpTools() : []), ...(this.snippets ? SNIPPET_TOOLS : []),
        ...(this.cliSettings ? CLI_SETTINGS_TOOLS : []),
        ...projectToolsFor(this.projects, runId),
        ...(this.extensions?.skillTools?.(runId) || []),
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
