// Pure per-conversation telemetry extractor (Tier-1 projection).
// Eliminates Claude session-cumulative double-counting via tree-ancestor dominance dedup,
// recovers Codex stopped/error deltas from codexUsage.total, separates scheduled vs human
// utterances (including followup parts & /btw), canonicalizes cross-engine tool names, and
// stores zero references to raw conv/msg objects to stay within tight RAM budgets.
import { normalizeModelId, resolveRunCost } from './analytics-pricing.js';
import { extractUtteranceTerms } from './analytics-text.js';
import { ownParts } from './translate-meta.js';
import { automatic } from './compactions.js';

export const RUN_DURATION_CAP_MS = 2 * 3600 * 1000; // 2h outlier cap per single run
const LIVE_STATUSES = new Set(['running', 'stopping', 'switching']);

export const TOOL_CATEGORIES = [
  { key: 'shell', label: '终端与命令' },
  { key: 'file_read', label: '代码读取与检索' },
  { key: 'file_edit', label: '文件写入与编辑' },
  { key: 'web', label: '网络搜索与抓取' },
  { key: 'browser', label: '云端浏览器操控' },
  { key: 'agent_orch', label: 'Agent 与任务编排' },
  { key: 'mcp_platform', label: 'MCP 与平台扩展' },
  { key: 'other', label: '其他工具' },
];

export const TOOL_CATEGORY_LABEL = Object.fromEntries(TOOL_CATEGORIES.map((c) => [c.key, c.label]));

/** Canonicalizes Claude, Codex, and Gemini/ACP tool names into 7 clean cross-engine buckets. */
export function canonicalizeTool(rawName, part = null) {
  const raw = String(rawName || '').trim();
  if (!raw) return { name: 'Tool', category: 'other' };
  const low = raw.toLowerCase();

  // Strip raw file paths leaked by Gemini ACP (e.g. "File ../workspace/.../app.js")
  if (/^file\s+/i.test(raw)) return { name: 'FileRead', category: 'file_read' };

  if (low === 'bash' || low === 'powershell' || low === 'commandexecution' || low === 'run_command' || low === 'run run_command') {
    return { name: 'Shell', category: 'shell' };
  }
  if (low === 'read' || low === 'read_file' || low === 'glob' || low === 'grep' || low === 'ls' || low === 'find_by_name' || low === 'grep_search' || low === 'list_dir') {
    return { name: raw.length <= 24 ? raw : 'FileRead', category: 'file_read' };
  }
  if (low === 'edit' || low === 'write' || low === 'multiedit' || low === 'notebookedit' || low === 'filechange' || low === 'edit_file' || low === 'write_file') {
    return { name: low === 'filechange' ? 'Edit' : raw, category: 'file_edit' };
  }
  if (low === 'websearch' || low === 'webfetch' || low === 'search_web' || low === 'read_url_content' || low.includes('search_web')) {
    return { name: 'WebSearch', category: 'web' };
  }
  if (low.startsWith('mcp__browseros-neo__') || low.includes('browseros')) {
    return { name: 'BrowserOS', category: 'browser' };
  }
  if (low === 'mcptoolcall') {
    const sum = String(part?.summary || '').toLowerCase();
    if (sum.includes('browseros')) return { name: 'BrowserOS', category: 'browser' };
    return { name: 'MCP', category: 'mcp_platform' };
  }
  if (low.startsWith('mcp__')) {
    return { name: raw.split('__')[1] || 'MCP', category: 'mcp_platform' };
  }
  if (
    low === 'agent' || low === 'task' || low === 'taskstop' || low === 'monitor' || low === 'toolsearch'
    || low === 'skill' || low === 'todowrite' || low.startsWith('run ')
    || /^(invoke_subagent|manage_subagents|manage_task|update_steps|schedule|send_message|run_workflow|ask_question)$/i.test(low)
  ) {
    return { name: raw.replace(/^Run\s+/i, '').slice(0, 28), category: 'agent_orch' };
  }
  if (raw.includes('/') || raw.includes('\\') || raw.length > 36) {
    return { name: 'OtherTool', category: 'other' };
  }
  return { name: raw, category: 'other' };
}

function parseMs(iso) {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) && t > 0 ? t : 0;
}

function msgTextOf(msg) {
  const out = [];
  for (const p of ownParts(msg)) {
    if (p?.type === 'text' && p.text) out.push(String(p.text));
  }
  return out.join('\n').trim();
}

function rawClaudeUsage(m) {
  const u = m?.usage;
  if (!u || typeof u !== 'object') return null;
  return {
    costUsd: Number(u.costUsd) || 0,
    input: Number(u.inputTokens) || 0,
    output: Number(u.outputTokens) || 0,
    cacheRead: Number(u.cacheReadTokens) || 0,
    cacheWrite: Number(u.cacheWriteTokens) || 0,
  };
}

function isDominatedBy(prev, cur) {
  if (prev.costUsd > cur.costUsd + 1e-6) return false;
  const fields = ['input', 'output', 'cacheRead', 'cacheWrite'];
  let ok = 0;
  for (const k of fields) {
    if (prev[k] <= cur[k]) ok += 1;
  }
  return ok >= 3 && prev.output <= cur.output && prev.cacheRead <= cur.cacheRead;
}

/**
 * Walks the conversation's parentId ancestor tree to find the nearest committed/monotonic
 * Claude ancestor sharing the same sessionId, handling stopped-turn rollbacks, mid-session
 * model switches, /compact no-ops, in-chat edit/regen branches, and forked prefixes.
 */
function dedupClaudeDelta(msg, byId) {
  const cur = rawClaudeUsage(msg);
  if (!cur) return { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  if (!msg.sessionId) return cur;
  let p = byId.get(msg.parentId);
  while (p) {
    if (p.role === 'assistant' && p.sessionId === msg.sessionId) {
      const prev = rawClaudeUsage(p);
      if (prev && isDominatedBy(prev, cur)) {
        return {
          costUsd: Math.max(0, cur.costUsd - prev.costUsd),
          input: Math.max(0, cur.input - prev.input),
          output: Math.max(0, cur.output - prev.output),
          cacheRead: Math.max(0, cur.cacheRead - prev.cacheRead),
          cacheWrite: Math.max(0, cur.cacheWrite - prev.cacheWrite),
        };
      }
    }
    p = byId.get(p.parentId);
  }
  return cur;
}

/**
 * Computes authoritative per-turn Codex token deltas from codexUsage.total along the
 * codexThreadId ancestor chain (recovering stopped/error turns where msg.usage is missing).
 */
function dedupCodexDelta(msg, byId) {
  const tot = msg.codexUsage?.total;
  if (tot && typeof tot === 'object') {
    const curIn = Number(tot.inputTokens) || 0;
    const curOut = Number(tot.outputTokens) || 0;
    const curCR = Number(tot.cachedInputTokens) || 0;
    const curCW = Number(tot.cacheWriteInputTokens) || 0;
    let prevTot = null;
    let p = byId.get(msg.parentId);
    while (p) {
      if (p.role === 'assistant' && p.codexUsage?.total) {
        const sameThread = !msg.codexThreadId || !p.codexThreadId || p.codexThreadId === msg.codexThreadId;
        const pt = p.codexUsage.total;
        if (sameThread && (Number(pt.inputTokens) || 0) <= curIn && (Number(pt.outputTokens) || 0) <= curOut) {
          prevTot = pt;
          break;
        }
      }
      p = byId.get(p.parentId);
    }
    if (prevTot) {
      const dRawIn = Math.max(0, curIn - (Number(prevTot.inputTokens) || 0));
      const cacheRead = Math.max(0, curCR - (Number(prevTot.cachedInputTokens) || 0));
      const input = Math.max(0, dRawIn - cacheRead);
      const cacheWrite = Math.max(0, curCW - (Number(prevTot.cacheWriteInputTokens) || 0));
      const output = Math.max(0, curOut - (Number(prevTot.outputTokens) || 0));
      return { costUsd: Number(msg.usage?.costUsd) || 0, input, output, cacheRead, cacheWrite };
    }
    return {
      costUsd: Number(msg.usage?.costUsd) || 0,
      input: Math.max(0, curIn - curCR),
      output: curOut,
      cacheRead: curCR,
      cacheWrite: curCW,
    };
  }
  if (msg.usage) {
    return {
      costUsd: Number(msg.usage.costUsd) || 0,
      input: Number(msg.usage.inputTokens) || 0,
      output: Number(msg.usage.outputTokens) || 0,
      cacheRead: Number(msg.usage.cacheReadTokens) || 0,
      cacheWrite: Number(msg.usage.cacheWriteTokens) || 0,
    };
  }
  const last = msg.codexUsage?.last;
  if (last) {
    const cr = Number(last.cachedInputTokens) || 0;
    return {
      costUsd: 0,
      input: Math.max(0, (Number(last.inputTokens) || 0) - cr),
      output: Number(last.outputTokens) || 0,
      cacheRead: cr,
      cacheWrite: Number(last.cacheWriteInputTokens) || 0,
    };
  }
  return { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

export function msgFingerprint(m) {
  return `${m.role}|${m.createdAt || ''}|${m.finishedAt || ''}|${m.sessionId || m.codexThreadId || m.geminiSessionId || ''}`;
}

export function convVersionKey(conv) {
  const msgs = conv?.messages || [];
  const last = msgs[msgs.length - 1];
  return `${conv?.updatedAt || ''}|${msgs.length}|${last?.status || ''}|${last?.finishedAt || ''}|${conv?.projectId || ''}|${conv?.title || ''}|${conv?.btw?.length || 0}`;
}

/**
 * Extracts lean, self-contained analytics facts from a single Conversation object.
 * `forkedFingerprints` (optional Set) suppresses cloned pre-fork messages while keeping
 * them inside `byId` so post-fork turns still compute exact session deltas!
 */
export function extractConvFacts(conv, { forkedFingerprints = null } = {}) {
  const msgs = Array.isArray(conv?.messages) ? conv.messages : [];
  const byId = new Map();
  const childrenByParent = new Map();
  for (const m of msgs) {
    if (!m?.id) continue;
    byId.set(m.id, m);
    const pk = m.parentId || '_root';
    let arr = childrenByParent.get(pk);
    if (!arr) { arr = []; childrenByParent.set(pk, arr); }
    arr.push(m);
  }

  const convCreatedMs = parseMs(conv?.createdAt);
  const isCloned = (m) => {
    if (!forkedFingerprints || !conv?.forkedFrom) return false;
    const mts = parseMs(m.createdAt);
    if (convCreatedMs && mts && mts >= convCreatedMs) return false;
    return forkedFingerprints.has(msgFingerprint(m));
  };

  // Detect scheduled vs human accurately: userMsg.scheduledTask OR any child assistant scheduledTaskId
  const scheduledUserIds = new Set();
  for (const m of msgs) {
    if (m.role === 'user') {
      const kids = childrenByParent.get(m.id) || [];
      if (m.scheduledTask || kids.some((k) => k.role === 'assistant' && k.scheduledTaskId)) {
        scheduledUserIds.add(m.id);
      }
    }
  }

  // Detect sibling branches (regen / edit)
  let regenBranches = 0;
  let editBranches = 0;
  for (const [, kids] of childrenByParent) {
    const assts = kids.filter((k) => k.role === 'assistant' && !isCloned(k));
    if (assts.length > 1) regenBranches += assts.length - 1;
    const users = kids.filter((k) => k.role === 'user' && !isCloned(k) && !scheduledUserIds.has(k.id));
    if (users.length > 1) editBranches += users.length - 1;
  }

  const runs = [];
  const utterances = []; // human prompts, followups, btw
  const toolCounts = Object.create(null);
  const toolCatCounts = Object.create(null);
  let activeRuns = 0;
  let forkedDeduped = 0;
  let compactCount = 0;
  let approvalCount = 0;
  let inferredSteers = 0;

  // Pre-collect human user timestamps for inferred-steer detection (stopped turn followed <=5s by user msg)
  const humanUserTs = [];
  for (const m of msgs) {
    if (m.role === 'user' && !scheduledUserIds.has(m.id) && !isCloned(m)) {
      const ts = parseMs(m.createdAt);
      if (ts) humanUserTs.push(ts);
    }
  }
  humanUserTs.sort((a, b) => a - b);

  for (const m of msgs) {
    const cloned = isCloned(m);
    if (cloned) { forkedDeduped += 1; continue; }

    if (m.role === 'user') {
      if (scheduledUserIds.has(m.id)) continue;
      const ts = parseMs(m.createdAt);
      if (!ts) continue;
      const text = msgTextOf(m);
      const bag = text ? extractUtteranceTerms(text) : null;
      utterances.push({ ts, kind: 'prompt', chars: text.length, bag });
      continue;
    }

    if (m.role !== 'assistant') continue;
    const status = String(m.status || 'done');
    if (LIVE_STATUSES.has(status)) { activeRuns += 1; continue; }

    const provider = String(m.provider || m.requested?.provider || conv?.settings?.provider || (m.codexUsage ? 'codex' : 'claude')).toLowerCase();
    // An agent on another platform goes by its name: its model is not known, and its id says nothing.
    const rawModel = m.modelUsed || m.delivery?.to || m.requested?.model || conv?.settings?.model || 'default';
    const model = normalizeModelId(rawModel, provider);
    const projectId = m.projectId !== undefined ? (m.projectId || null) : (conv?.projectId || null);
    const scheduled = Boolean(m.scheduledTaskId || scheduledUserIds.has(m.parentId));
    const createdMs = parseMs(m.createdAt);
    const finishedMs = parseMs(m.finishedAt);
    const ts = finishedMs || createdMs || parseMs(conv?.updatedAt);
    if (!ts) continue;

    // Wall-clock duration primary (Claude multi-result overwrites usage.durationMs)
    const rawWallMs = (createdMs && finishedMs && finishedMs > createdMs)
      ? finishedMs - createdMs
      : Math.max(0, Number(m.usage?.durationMs) || 0);
    const capped = rawWallMs > RUN_DURATION_CAP_MS;
    const durationMs = Math.min(rawWallMs, RUN_DURATION_CAP_MS);

    let tok;
    if (provider === 'claude') tok = dedupClaudeDelta(m, byId);
    else if (provider === 'codex') tok = dedupCodexDelta(m, byId);
    else {
      const u = m.usage || {};
      tok = {
        costUsd: Number(u.costUsd) || 0,
        input: Number(u.inputTokens) || 0,
        output: Number(u.outputTokens) || 0,
        cacheRead: Number(u.cacheReadTokens) || 0,
        cacheWrite: Number(u.cacheWriteTokens) || 0,
      };
    }

    const costInfo = resolveRunCost({
      reportedCostUsd: tok.costUsd,
      model,
      input: tok.input,
      output: tok.output,
      cacheWrite: tok.cacheWrite,
      cacheRead: tok.cacheRead,
    });

    let runTools = 0;
    let runFollowups = 0;
    for (const part of m.parts || []) {
      if (!part) continue;
      if (part.type === 'tool') {
        runTools += 1;
        const c = canonicalizeTool(part.name, part);
        toolCatCounts[c.category] = (toolCatCounts[c.category] || 0) + 1;
        const tKey = `${c.category}|${c.name}`;
        toolCounts[tKey] = (toolCounts[tKey] || 0) + 1;
      } else if (part.type === 'followup' && !scheduled) {
        runFollowups += 1;
        const fts = parseMs(part.createdAt) || createdMs || ts;
        const fText = String(part.translation?.original || part.text || '').trim();
        utterances.push({
          ts: fts,
          kind: 'followup',
          chars: fText.length,
          bag: fText ? extractUtteranceTerms(fText) : null,
        });
      } else if (part.type === 'compact') {
        compactCount += 1;
      } else if (part.type === 'approval') {
        approvalCount += 1;
      }
    }

    if (!scheduled && status === 'stopped' && finishedMs) {
      if (humanUserTs.some((t) => t >= finishedMs && t - finishedMs <= 5000)) inferredSteers += 1;
    }

    runs.push({
      msgId: m.id,
      autoCompactions: automatic(conv, m).length,
      convId: conv.id,
      projectId,
      provider,
      model,
      machine: m.machine || m.requested?.machine || conv?.settings?.machine || null,
      status,
      scheduled,
      ts,
      startMs: createdMs || Math.max(0, ts - durationMs),
      endMs: finishedMs || ts,
      rawWallMs,
      durationMs,
      capped,
      input: Math.max(0, Math.round(tok.input)),
      output: Math.max(0, Math.round(tok.output)),
      cacheWrite: Math.max(0, Math.round(tok.cacheWrite)),
      cacheRead: Math.max(0, Math.round(tok.cacheRead)),
      costUsd: costInfo.costUsd,
      costBasis: costInfo.basis,
      toolCount: runTools,
      followupCount: runFollowups,
    });
  }

  for (const b of conv?.btw || []) {
    const ts = parseMs(b?.createdAt);
    if (!ts) continue;
    const q = String(b.question || '').trim();
    utterances.push({ ts, kind: 'btw', chars: q.length, bag: q ? extractUtteranceTerms(q) : null });
  }

  return {
    convId: conv.id,
    versionKey: convVersionKey(conv),
    title: conv.title || '',
    projectId: conv.projectId || null,
    createdAt: conv.createdAt || '',
    updatedAt: conv.updatedAt || '',
    runs,
    utterances,
    toolCounts,
    toolCatCounts,
    activeRuns,
    forkedDeduped,
    regenBranches,
    editBranches,
    compactCount,
    approvalCount,
    inferredSteers,
  };
}
