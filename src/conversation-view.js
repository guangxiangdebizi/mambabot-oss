import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { pathTo, resumePlan } from './store.js';
import { codexContext, codexThreadPlan } from './codex.js';
import { claudeLimitSettings } from './context-limits.js';
import { catalogKey, idOfRuntime, machineField } from './runtimes.js';
import { sessionCost } from './context.js';
import { computeContextMeter, meterFromStatusContext } from './context-meter.js';
import { titleMatches } from './search.js';
import { isUntakenRun, runsByTask, scheduledTaskOf, taskHistory, taskRows } from './scheduled-runs.js';
import { ownParts } from './translate-meta.js';

const compress = promisify(gzip);
const PAGE_BYTES = 64 * 1024;
const TEXT_PREVIEW = 16000;

export function messageView(message, { fullText = false } = {}) {
  let remaining = TEXT_PREVIEW;
  let truncated = false;
  const live = ['running', 'stopping'].includes(message.status);
  const parts = (message.parts || []).map((part) => {
    if (part.type === 'tool') {
      const { detail, output, ...summary } = part;
      return { ...summary, deferredDetail: Boolean(detail || output) };
    }
    if (part.type === 'text' && message.role === 'assistant' && !live && !fullText) {
      const text = (part.text || '').slice(0, remaining);
      remaining -= text.length;
      truncated ||= text.length < (part.text || '').length;
      return { ...part, text };
    }
    return part;
  });
  return { ...message, parts, ...(truncated ? { deferredText: true } : {}) };
}

// Keep tree metadata for branch navigation, but send bodies only for the requested window.
export function conversationWindow(conv, params, meterOpts = null) {
  const leafId = params.get('leaf') || conv.leafId;
  if (leafId && !conv.messages.some((m) => m.id === leafId)) {
    throw Object.assign(new Error('Unknown branch'), { status: 400 });
  }
  const path = pathTo(conv, leafId);
  const around = params.get('around');
  const before = params.get('before');
  const limit = Math.min(30, Math.max(1, Number(params.get('limit')) || 30));
  const selected = new Map();
  let bytes = 0;
  let firstIdx = path.length;

  if (around) {
    const hit = path.findIndex((m) => m.id === around);
    if (hit < 0) throw Object.assign(new Error('Invalid around cursor'), { status: 400 });
    const start = Math.max(0, hit - Math.floor(limit / 2));
    const end = Math.min(path.length, start + limit);
    firstIdx = start;
    for (let i = start; i < end; i++) {
      const view = messageView(path[i]);
      const size = Buffer.byteLength(JSON.stringify(view));
      if (selected.size && i > hit && bytes + size > PAGE_BYTES) break;
      selected.set(view.id, view);
      bytes += size;
    }
  } else {
    const end = before ? path.findIndex((m) => m.id === before) : path.length;
    if (end < 0) throw Object.assign(new Error('Invalid history cursor'), { status: 400 });
    for (let i = end - 1; i >= 0 && selected.size < limit; i--) {
      const view = messageView(path[i]);
      const size = Buffer.byteLength(JSON.stringify(view));
      if (selected.size && bytes + size > PAGE_BYTES) break;
      selected.set(view.id, view);
      bytes += size;
    }
    firstIdx = end - selected.size;
  }

  const messages = conv.messages.map((m) => selected.get(m.id) || {
    id: m.id, parentId: m.parentId, role: m.role, createdAt: m.createdAt,
    status: m.status, sessionId: m.sessionId, tailUuid: m.tailUuid, tipKey: m.tipKey,
    parts: [], deferred: true,
  });
  return {
    messages, leafId, tips: conv.tips || {},
    contextMeter: computeContextMeter(conv, meterOpts ? { ...meterOpts, leafId } : leafId),
    window: {
      firstId: path[firstIdx]?.id || null,
      hasMore: firstIdx > 0, count: selected.size, bodyBytes: bytes,
      ...(around ? { around } : {}),
    },
  };
}

export async function sendConversationJson(req, res, body) {
  const start = performance.now();
  const raw = Buffer.from(JSON.stringify(body));
  const serialized = performance.now();
  const acceptsGzip = (req.headers['accept-encoding'] || '').split(',').some((entry) => {
    const [name, ...options] = entry.trim().split(';');
    const q = options.find((s) => s.trim().startsWith('q='));
    return name === 'gzip' && (!q || Number(q.trim().slice(2)) > 0);
  });
  const data = acceptsGzip && raw.length >= 1024 ? await compress(raw) : raw;
  if (res.destroyed) return;
  const compressed = performance.now();
  const headers = {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Length': data.length, Vary: 'Accept-Encoding',
    'Server-Timing': `serialize;dur=${(serialized - start).toFixed(2)}, compress;dur=${(compressed - serialized).toFixed(2)}`,
    ...(data !== raw ? { 'Content-Encoding': 'gzip' } : {}),
  };
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.writeHead(200);
  res.end(data);
}

export function conversationSummary(conv, runs) {
  const running = runs.isRunning(conv.id);
  const approvals = running ? (runs.pendingApprovals?.(conv.id) || 0) : 0;
  const leaf = conv.leafId ? conv.messages?.find((m) => m.id === conv.leafId) : null;
  const activityState = approvals > 0 ? 'approval' : running ? 'running' : (['error', 'timeout', 'unknown'].includes(leaf?.status) ? 'error' : 'idle');
  const scheduledTask = scheduledTaskOf(conv, runs.taskName);
  const unread = Boolean(!running && conv.lastReplyAt && (!conv.lastReadAt || conv.lastReplyAt > conv.lastReadAt));
  return {
    id: conv.id, title: conv.title, updatedAt: conv.updatedAt, running, activityState, approvals, unread,
    ...(conv.pendingSend ? { waiting: conv.pendingSend.error ? 'failed' : 'queued' } : {}),
    ...(conv.nextTurns ? { nextRevision: conv.nextTurns.revision } : {}),
    ...(conv.compactHintClosed ? { compactHintClosed: true } : {}),
    ...(conv.codexCopy ? { codexCopy: true } : {}),
    archived: Boolean(conv.archived),
    settings: conv.settings || { model: null, effort: null }, projectId: conv.projectId || null,
    pinned: Number.isFinite(conv.pin),
    ...(scheduledTask ? { scheduledTask } : {}),
  };
}

/** About 60 characters of message text around the first match of `q` (lowercase), or null. */
export function messageExcerpt(conv, q) {
  for (const m of conv.messages) {
    for (const p of [...ownParts(m), ...(m.parts || [])]) { // what was written first, then what was sent
      if ((p.type !== 'text' && p.type !== 'followup') || !p.text) continue;
      const text = p.text.replace(/\s+/g, ' ');
      const i = text.toLowerCase().indexOf(q);
      if (i < 0) continue;
      const start = Math.max(0, i - 20);
      return `${start ? '…' : ''}${text.slice(start, i + q.length + 40)}${i + q.length + 40 < text.length ? '…' : ''}`;
    }
  }
  return null;
}

export function makeTitle(text) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 40 ? `${line.slice(0, 39)}…` : line;
}

/**
 * `ids=<id>,<id>` gives those chats, archived ones too, whatever else is asked.
 * `q` searches everything said, with `in=title` only the titles.
 * `scheduled=0` leaves out the runs of scheduled tasks nobody followed up on, `scheduled=tasks` also
 * returns them as one row per task, and `task=<id>` lists those of one task. Without them (search,
 * the state filters, the archive) and with `foldRuns` off, a run is listed like any other chat.
 * `search(convs, q, want)` gives the first `want` hits among `convs` by id (conversation-search.js).
 */
export async function filterConversations(all, params, runs, { search, foldRuns = true, archivedProjects = new Set() }) {
  const pageSize = Math.min(200, Math.max(1, Number(params.get('limit')) || 40));
  if (params.has('task')) {
    const { page, nextCursor } = taskHistory(runsByTask(all, { archivedProjects }).get(params.get('task')), { limit: pageSize, before: params.get('before') || '' });
    return { conversations: page.map((c) => conversationSummary(c, runs)), nextCursor };
  }
  if (params.has('ids')) {
    const ids = new Set(params.get('ids').split(','));
    return { conversations: all.filter((c) => ids.has(c.id)).map((c) => conversationSummary(c, runs)) };
  }
  const scheduled = foldRuns ? params.get('scheduled') : null;
  const q = (params.get('q') || '').trim();
  let list = all.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
  const archived = params.get('archived') || '0';
  if (archived === '0') list = list.filter((c) => !c.archived);
  else if (archived === '1') list = list.filter((c) => Boolean(c.archived));
  const project = params.get('project');
  if (project === 'none') list = list.filter((c) => !c.projectId);
  else if (project) list = list.filter((c) => c.projectId === project);
  const pinned = params.get('pinned');
  if (pinned === '1') list = list.filter((c) => Number.isFinite(c.pin)).sort((a, b) => a.pin - b.pin);
  else if (pinned === '0') list = list.filter((c) => !Number.isFinite(c.pin));
  if (scheduled) list = list.filter((c) => !isUntakenRun(c));
  const stateFilter = params.get('state');
  if (stateFilter) {
    list = list.filter((c) => {
      const s = conversationSummary(c, runs);
      if (stateFilter === 'unread') return s.unread;
      return s.activityState === stateFilter;
    });
  }
  const before = params.get('before');
  if (params.has('limit') && before) {
    const [u, id] = before.split('|');
    list = list.filter((c) => c.updatedAt < u || (c.updatedAt === u && c.id < id));
  }
  let matches = new Map();
  if (q && params.get('in') === 'title') list = list.filter((c) => titleMatches(c, q));
  else if (q) {
    // One more than a page tells whether another page follows.
    matches = await search(list, q, params.has('limit') ? pageSize + 1 : Infinity);
    list = list.filter((c) => matches.has(c.id));
  }
  const view = (c) => {
    const base = conversationSummary(c, runs);
    const m = matches.get(c.id);
    if (!m) return base;
    return {
      ...base,
      ...(m.snippet ? { snippet: m.snippet } : {}),
      ...(m.matchedMessageId ? { matchedMessageId: m.matchedMessageId } : {}),
      matchCount: m.matchCount,
    };
  };
  // With the first page only: the pages after it add to the list, not to the rows above it.
  const rows = scheduled === 'tasks' && !before
    ? { scheduledTasks: taskRows(runsByTask(all, { archivedProjects }), (c) => conversationSummary(c, runs), runs.taskName) } : {};
  if (!params.has('limit')) return { conversations: list.map(view), ...rows };
  const page = list.slice(0, pageSize);
  const last = page[page.length - 1];
  return {
    conversations: page.map(view),
    nextCursor: list.length > pageSize && last ? `${last.updatedAt}|${last.id}` : null,
    ...rows,
  };
}

export function summarizeMessagesSpend(msgs) {
  const t = { costUsd: 0, replies: 0, unrecorded: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const m of msgs) {
    if (m.role !== 'assistant' || m.status === 'running' || m.status === 'stopping') continue;
    t.replies += 1;
    if (!m.usage || (m.usage.costUsd === null && m.provider !== 'codex' && m.provider !== 'gemini')) { t.unrecorded += 1; continue; }
    t.costUsd += m.usage.costUsd || 0;
    for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) t[k] += m.usage[k] || 0;
  }
  t.costUsd = Math.round(t.costUsd * 1e6) / 1e6;
  return t;
}

export async function buildConversationStatus(conv, {
  cfg, catalog, runs, remoteSvcs, contextProbe, rt, sel, providerName, cwd, dir,
  geminiContextOf = null, geminiPlanOf = null, injectedMemory = null, features = null, sharedSessions = null,
}) {
  const path = pathTo(conv, conv.leafId);
  const compacts = path.flatMap((m) => (m.role === 'assistant' ? m.parts.filter((p) => p.type === 'compact' && p.state === 'done').map((p) => ({ ...p, at: m.finishedAt })) : []));
  const leaf = path[path.length - 1];
  const lastReply = path.filter((x) => x.role === 'assistant').at(-1);
  const info = catalog.find(sel.model, catalogKey(rt));
  const isRunning = runs.isRunning(conv.id);
  let context = null;
  let contextError = null;
  let plan = resumePlan(conv, leaf?.id ?? null);
  let precision = 'stream';
  if (rt.provider === 'codex') {
    context = lastReply?.provider === 'codex' && (lastReply.machine || null) === (rt.machine || null) && (lastReply.account || null) === (rt.account || null) ? codexContext(lastReply) : null;
    if (!context) contextError = '这个分支还没有 Codex 回复，发出一条消息后会显示';
    plan = { ok: true, resume: codexThreadPlan(conv, leaf?.id ?? null, rt.machine || null, rt.account || null).mode !== 'new' ? {} : null };
  } else if (rt.provider === 'gemini' && geminiContextOf) {
    const last = [...path].reverse().find((m) => m.role === 'assistant' && m.provider === 'gemini' && (m.machine || null) === (rt.machine || null) && m.geminiContext);
    context = last ? geminiContextOf(last) : null;
    if (!context) contextError = '这个分支还没有 Antigravity 上下文记录，发出一条消息后会显示';
    const gp = geminiPlanOf ? geminiPlanOf(conv, leaf?.id ?? null, cwd, rt.account || null, rt.machine || null) : { mode: 'new' };
    plan = { ok: true, resume: (gp.mode === 'resume' || Boolean(lastReply)) ? {} : null };
  } else if (rt.machine) {
    contextError = `「${remoteSvcs.nameOf(rt.machine)}」上的 Claude 暂不支持实时统计上下文`;
    if ((lastReply?.machine || null) !== rt.machine) plan = { ok: true, resume: null };
  } else if (rt.provider !== 'claude') {
    contextError = `${providerName(rt.provider)} 上下文统计暂不支持实时探测`;
  } else if (isRunning && lastReply?.claudeContext?.maxTokens) {
    const cc = lastReply.claudeContext;
    context = {
      totalTokens: cc.totalTokens, maxTokens: cc.maxTokens,
      percentage: Math.round((cc.totalTokens / cc.maxTokens) * 100), model: lastReply.modelUsed || sel.model, categories: [],
    };
  } else if (!plan.ok) {
    contextError = plan.error;
  } else {
    try {
      context = await contextProbe.get({ resume: plan.resume, model: sel.model, cwd, dir, settings: claudeLimitSettings(sel.contextLimit) });
      precision = 'exact';
    } catch (err) {
      if (lastReply?.claudeContext?.maxTokens) {
        const cc = lastReply.claudeContext;
        context = {
          totalTokens: cc.totalTokens, maxTokens: cc.maxTokens,
          percentage: Math.round((cc.totalTokens / cc.maxTokens) * 100), model: lastReply.modelUsed || sel.model, categories: [],
        };
      } else {
        contextError = err.message;
      }
    }
  }
  const baseMeter = computeContextMeter(conv, {
    leafId: conv.leafId, runtime: rt, features, sharedSessions, running: isRunning,
    machineName: rt.machine ? remoteSvcs.nameOf(rt.machine) : null,
  });
  const calibrated = context
    ? meterFromStatusContext(context, {
      provider: rt.provider, machine: rt.machine || null, model: context.model || sel.model,
      canCompact: baseMeter.canCompact, live: isRunning, precision,
    })
    : null;
  const sessionIds = [...new Set(conv.messages.filter((m) => m.role === 'assistant' && m.sessionId).map((m) => m.sessionId))];
  const costs = await Promise.all(sessionIds.map((id) => sessionCost(cfg, id, cwd)));
  const cli = sessionIds.length ? {
    costUsd: Math.round(costs.reduce((a, c) => a + (c?.costUsd || 0), 0) * 1e6) / 1e6,
    sessions: sessionIds.length, missing: costs.filter((c) => !c).length,
  } : null;
  return {
    runtime: idOfRuntime(rt), provider: rt.provider, ...machineField(rt),
    model: { value: sel.model, effort: sel.effort || null, displayName: info?.displayName || sel.model, resolvedModel: info?.resolvedModel || null },
    running: isRunning,
    hasSession: Boolean(plan.ok && plan.resume),
    context, contextError, contextMeter: calibrated || baseMeter, ...(injectedMemory ? { injectedMemory } : {}),
    spend: { branch: summarizeMessagesSpend(path), all: summarizeMessagesSpend(conv.messages), cli },
    compactions: compacts.length,
    lastCompact: compacts.length ? compacts[compacts.length - 1] : null,
    fetchedAt: new Date().toISOString(),
  };
}
