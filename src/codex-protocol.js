// Pure Codex protocol helpers: dynamic model + serviceTier parsing, skill discovery,
// permission mapping, thread resume/fork planning, context extraction, and approval shaping.
import { extractCodexLastTokens } from './context-meter.js';
import { pathTo } from './store.js';
import { normalizeServiceTiers, normalizeVendorCommands } from './vendor-caps.js';

export const clip = (value) => String(value ?? '').slice(0, 16000);

export const safeJson = (value) => JSON.stringify(value, function redact(key, item) {
  if (/password|api.?key|access.?token|refresh.?token|authorization|secret/i.test(key)) return '[redacted]';
  if (this?.sensitive && ['value', 'text', 'fields'].includes(key)) return '[redacted]';
  return item;
}, 2);

export const sumUsage = (a, b) => Object.fromEntries(['inputTokens', 'cachedInputTokens', 'outputTokens', 'totalTokens']
  .map((k) => [k, (a?.[k] || 0) + (b?.[k] || 0)]));

export function codexModels(list) {
  return (list || []).filter((m) => typeof m.model === 'string' && m.model).map((m) => {
    const efforts = (m.supportedReasoningEfforts || []).filter((e) => typeof e?.reasoningEffort === 'string');
    const serviceTiers = normalizeServiceTiers(m.serviceTiers, m.additionalSpeedTiers);
    const defaultServiceTier = typeof m.defaultServiceTier === 'string' && serviceTiers.some((t) => t.id === m.defaultServiceTier)
      ? m.defaultServiceTier : null;
    return {
      value: m.model, resolvedModel: m.model, displayName: m.displayName || m.model, description: m.description || '',
      efforts: efforts.map((e) => e.reasoningEffort),
      effortInfo: Object.fromEntries(efforts.filter((e) => e.description).map((e) => [e.reasoningEffort, String(e.description)])),
      ...(typeof m.defaultReasoningEffort === 'string' ? { defaultEffort: m.defaultReasoningEffort } : {}),
      ...(serviceTiers.length ? { serviceTiers } : {}),
      ...(defaultServiceTier ? { defaultServiceTier } : {}),
    };
  });
}

/** Normalizes `skills/list` responses (nested `{ data: [{ skills }] }` or flat `{ skills }`) to command rows. */
export function codexCommands(rawSkills) {
  const flat = [];
  if (Array.isArray(rawSkills?.data)) {
    for (const bucket of rawSkills.data) {
      if (Array.isArray(bucket?.skills)) flat.push(...bucket.skills);
    }
  }
  if (Array.isArray(rawSkills?.skills)) flat.push(...rawSkills.skills);
  return normalizeVendorCommands(flat, { source: 'codex', defaultKind: 'skill', defaultPrefix: '$' });
}

/**
 * `noSandbox`: Codex on one of the owner's Windows computers. Its sandbox needs a one-time setup
 * with an elevation prompt on that desktop, which an SSH session can never answer (the reply would
 * hang). So it runs unsandboxed there and every command that is not plainly read-only waits for
 * the owner's approval card instead, whatever the mode, except 完全放行.
 */
export function codexPermissions(mode = 'manual', { noSandbox = false } = {}) {
  if (mode === 'bypassPermissions') return { approvalPolicy: 'never', sandbox: 'danger-full-access' };
  if (noSandbox) return { approvalPolicy: 'untrusted', sandbox: 'danger-full-access' };
  return { approvalPolicy: mode === 'auto' ? 'on-request' : 'untrusted', sandbox: mode === 'manual' ? 'read-only' : 'workspace-write' };
}

/** How a Codex reply continues its branch (resume newest, fork older, or start new thread). */
export function codexThreadPlan(conv, parentId, machine = null, account = null) {
  const prior = pathTo(conv, parentId).filter((m) => m.role === 'assistant').at(-1);
  if (prior?.provider !== 'codex' || !prior.codexPersistent || !prior.codexThreadId) return { mode: 'new' };
  if (prior.status && prior.status !== 'done') return { mode: 'new' };
  if ((prior.machine || null) !== (machine || null)) return { mode: 'new' };
  if ((prior.account || null) !== (account || null)) return { mode: 'new' };
  if (conv.tips?.[`codex:${prior.codexThreadId}`] === prior.id) return { mode: 'resume', threadId: prior.codexThreadId };
  if (prior.codexTurnId) return { mode: 'fork', threadId: prior.codexThreadId, lastTurnId: prior.codexTurnId };
  return { mode: 'new' };
}

/** Context window of a branch from its newest Codex reply. */
export function codexContext(msg) {
  const u = msg?.codexUsage;
  const totalTokens = extractCodexLastTokens(u);
  if (totalTokens === null || !u?.modelContextWindow) return null;
  return {
    totalTokens, maxTokens: u.modelContextWindow, percentage: Math.round((totalTokens / u.modelContextWindow) * 100),
    model: msg.modelUsed || null, categories: [],
  };
}

/** What one of Codex's requests asks the owner, and the answer Codex expects for yes and no. */
export function approvalOf(method, params) {
  const command = method === 'item/commandExecution/requestApproval';
  const file = method === 'item/fileChange/requestApproval';
  const permissions = method === 'item/permissions/requestApproval';
  const mcpApproval = method === 'mcpServer/elicitation/request' && params.mode === 'form'
    && params._meta?.codex_approval_kind === 'mcp_tool_call'
    && params.requestedSchema?.type === 'object'
    && Object.keys(params.requestedSchema.properties || {}).length === 0
    && !(params.requestedSchema.required || []).length;
  const questions = method === 'item/tool/requestUserInput' ? params.questions || [] : [];
  const pairs = questions.map((q) => ({
    id: q.id,
    accept: q.options?.find((o) => /^(Accept|Allow(?: once)?|Yes)(?:\s*\(.*\))?$/i.test(o.label))?.label,
    decline: q.options?.find((o) => /^(Decline|Deny|No|Cancel)(?:\s*\(.*\))?$/i.test(o.label))?.label,
  }));
  const binary = questions.length > 0 && pairs.every((p) => p.accept && p.decline);
  const result = (allow) => (command || file ? { decision: allow ? 'accept' : 'decline' }
    : permissions ? { permissions: allow ? params.permissions : {}, scope: 'turn' }
      : mcpApproval ? { action: allow ? 'accept' : 'decline', content: allow ? {} : null }
        : { answers: Object.fromEntries(pairs.map((p) => [p.id, { answers: [allow ? p.accept : p.decline] }])) });
  return { command, file, mcpApproval, questions, supported: command || file || permissions || binary || mcpApproval, result };
}
