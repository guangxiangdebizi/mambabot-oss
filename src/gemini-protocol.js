import { lstat, mkdir, readlink, rm, symlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { clipText as clipStr } from './retained-text.js';
import { pathTo } from './store.js';
import { sanitizeChildEnv } from './proc.js';
import { discoverAcpServiceTiers } from './vendor-caps.js';

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_RE = /^(.+)-(low|medium|high|xhigh|max)$/;
const EPOCH_YEAR_2000 = Date.UTC(2000, 0, 1);

// How Antigravity words a Google account it will not serve, and what MambaBot says then.
export const VERIFICATION_REQUIRED = /VALIDATION_REQUIRED|Verification Required|Verify your account|真人验证|设备验证/i;
export const VERIFICATION_ERROR = 'Google 账号验证未放行（VALIDATION_REQUIRED）';

const lastLine = (text) => text.trimEnd().split('\n').at(-1).trim();
/** What Antigravity adds as the last line of an answer it could not finish: 「⚠ Individual quota reached. … Resets in 2h」. */
export const limitNotice = (text) => /^⚠\s+(.*\b(?:quota|limit) reached\b.*)$/i.exec(lastLine(text))?.[1] || null;
/** The same for a sign-in that is over: 「Authentication expired. Please log back in.」 */
export const signedOutNotice = (text) => /^(?:⚠\s+)?(authentication (?:has )?expired\b.{0,80}\blog (?:back )?in\b.*)$/i.exec(lastLine(text))?.[1] || null;

export const isGeminiModel = (id) => String(id || '').startsWith('gemini-');
const VENDORS = [[/^claude-/, 'Anthropic'], [/^(gpt-|o\d)/, 'OpenAI']];
const stripEffortLabel = (name) => String(name || '').replace(/\s*\((?:Low|Medium|High|XHigh|Extra|Max)\)\s*$/i, '').trim();

export { clipStr };
export const safeAcpJson = (value) => JSON.stringify(value, (key, item) => (
  /password|api.?key|access.?token|refresh.?token|authorization|secret/i.test(key) ? '[redacted]' : item
), 2);

/** Splits `<base>-(low|medium|high|xhigh|max)` as a pure function without needing a loaded catalog. */
export function splitGeminiModelId(id) {
  const raw = String(id || '').trim();
  const m = raw.match(EFFORT_RE);
  return m ? { base: m[1], effort: m[2] } : { base: raw, effort: null };
}

/** Picks `effort` if supported, else nearest lower (then higher) effort in `EFFORT_ORDER`. */
export function nearestGeminiEffort(effort, supported) {
  if (!effort || !Array.isArray(supported) || !supported.length) return null;
  if (supported.includes(effort)) return effort;
  const idx = EFFORT_ORDER.indexOf(effort);
  if (idx < 0) return null;
  for (let i = idx - 1; i >= 0; i -= 1) if (supported.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
  for (let i = idx + 1; i < EFFORT_ORDER.length; i += 1) if (supported.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
  return null;
}

/** Projects a preferred default effort across a Gemini/Antigravity model catalog. */
export function applyGeminiDefaultEffort(models, preferredEffort) {
  if (!preferredEffort || !Array.isArray(models) || !models.length) return models || [];
  return models.map((m) => {
    if (!m?.efforts?.length) return m;
    const next = nearestGeminiEffort(preferredEffort, m.efforts);
    return next && next !== m.defaultEffort ? { ...m, defaultEffort: next } : m;
  });
}

/**
 * Collapses flat `(model, effort)` ACP variants into clean base models with per-model `efforts`
 * and a `variants` lookup table, while keeping non-effort models (like Orchestrator) intact.
 */
export function geminiModels(session, { blocked = new Set(), defaultEffort: preferredEffort = null } = {}) {
  const avail = (session?.models?.availableModels || []).filter((m) => m.modelId && !blocked.has(m.modelId));
  const modelOpt = (session?.configOptions || []).find((o) => o?.id === 'model' && Array.isArray(o.options));
  const configBases = new Map((modelOpt?.options || []).filter((o) => o?.value).map((o) => [o.value, o.name || o.value]));

  const prefixCounts = new Map();
  for (const m of avail) {
    const sp = splitGeminiModelId(m.modelId);
    if (sp.effort) prefixCounts.set(sp.base, (prefixCounts.get(sp.base) || 0) + 1);
  }
  const canGroup = (base) => configBases.has(base) || (prefixCounts.get(base) || 0) >= 2;

  const groups = new Map();
  const order = [];
  const ensure = (base, name) => {
    if (!groups.has(base)) {
      groups.set(base, { base, name, variants: {}, rawFirst: null });
      order.push(base);
    }
    return groups.get(base);
  };
  for (const [val, name] of configBases) ensure(val, name);
  for (const m of avail) {
    const sp = splitGeminiModelId(m.modelId);
    if (sp.effort && canGroup(sp.base)) {
      const g = ensure(sp.base, configBases.get(sp.base) || stripEffortLabel(m.name) || sp.base);
      g.variants[sp.effort] = m.modelId;
      g.rawFirst ||= m.modelId;
    } else {
      const g = ensure(m.modelId, configBases.get(m.modelId) || m.name || m.modelId);
      g.directId = m.modelId;
      g.rawFirst ||= m.modelId;
    }
  }

  const currentSp = splitGeminiModelId(session?.models?.currentModelId || '');
  const tierSpec = discoverAcpServiceTiers(session);
  const list = [];
  for (const base of order) {
    const g = groups.get(base);
    const efforts = EFFORT_ORDER.filter((e) => g.variants[e]);
    if (!efforts.length && !g.directId) continue;
    const vendor = VENDORS.find(([re]) => re.test(base))?.[1];
    const defaultEffort = efforts.length
      ? (nearestGeminiEffort(preferredEffort, efforts)
        || (currentSp.base === base && efforts.includes(currentSp.effort) && currentSp.effort)
        || (efforts.includes('high') ? 'high' : efforts[efforts.length - 1]))
      : null;
    list.push({
      value: base,
      resolvedModel: base,
      displayName: g.name || base,
      description: vendor ? `${vendor} · 经 Antigravity（Google AI 套餐额度）` : 'Google AI · Antigravity CLI',
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(efforts.length ? { variants: g.variants } : {}),
      ...(tierSpec.serviceTiers.length ? { serviceTiers: tierSpec.serviceTiers, serviceTierConfigId: tierSpec.configId } : {}),
      ...(tierSpec.defaultServiceTier ? { defaultServiceTier: tierSpec.defaultServiceTier } : {}),
    });
  }
  return [...list.filter((m) => isGeminiModel(m.value)), ...list.filter((m) => !isGeminiModel(m.value))];
}

/** Resolves `(model, effort)` (including legacy flat variant IDs) to an ACP `modelId`. */
export function resolveGeminiSelection(models, availableModels, model, effort, { defaultEffort: preferredEffort = null } = {}) {
  const availIds = new Set((availableModels || []).map((x) => x.modelId));
  const list = models?.length ? models : geminiModels({ models: { availableModels } }, { defaultEffort: preferredEffort });
  let info = list.find((m) => m.value === model) || null;
  let inferred = null;
  if (!info && model) {
    for (const m of list) {
      if (!m.variants) continue;
      for (const [eff, vid] of Object.entries(m.variants)) {
        if (vid === model) { info = m; inferred = eff; break; }
      }
      if (info) break;
    }
  }
  if (!info && model && availIds.has(model)) {
    const sp = splitGeminiModelId(model);
    return { model: sp.base || model, effort: effort || sp.effort || null, modelId: model };
  }
  if (!info) throw new Error('当前 Google 账号不支持所选模型');
  const preferred = preferredEffort && info.efforts?.length ? nearestGeminiEffort(preferredEffort, info.efforts) : null;
  const chosenEffort = effort || inferred || preferred || info.defaultEffort || info.efforts?.[0] || null;
  if (effort && info.efforts?.length && !info.efforts.includes(effort)) {
    throw new Error(`${info.displayName} 不支持这个推理强度`);
  }
  const modelId = info.variants && chosenEffort ? (info.variants[chosenEffort] || info.value) : info.value;
  if (availIds.size && !availIds.has(modelId)) throw new Error('当前 Google 账号不支持所选模型与推理强度组合');
  return { model: info.value, effort: info.efforts?.length ? chosenEffort : null, modelId };
}

/** Parses `agy usage --json` output into MambaBot's standard usage limits structure. */
export function normalizeGeminiUsage(raw, plan = null) {
  let obj = raw;
  if (typeof raw === 'string') {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{'));
    obj = null;
    for (const line of lines.reverse()) {
      try {
        const parsed = JSON.parse(line);
        if (parsed?.command?.data || parsed?.groups) { obj = parsed; break; }
      } catch { /* try earlier JSON line */ }
    }
    if (!obj) {
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try { obj = JSON.parse(raw.slice(start, end + 1)); } catch { obj = null; }
      }
    }
  }
  const groups = obj?.command?.data?.groups || obj?.groups;
  if (!Array.isArray(groups)) return { available: false, plan, limits: [], extraUsage: { enabled: false, utilization: null }, resets: null };
  const limits = [];
  for (const g of groups) {
    if (!g || !Array.isArray(g.buckets)) continue;
    const [gName, models] = /^gemini/i.test(g.name || '') ? ['Gemini 模型', ['gemini']]
      : /claude|gpt|3p/i.test(g.name || '') ? ['Claude / GPT 模型', ['claude', 'gpt']]
      : [String(g.name || '模型额度')];
    for (const b of g.buckets) {
      if (!b || typeof b !== 'object') continue;
      const num = Number(b.remaining_fraction);
      const valid = Number.isFinite(num);
      const rf = valid ? Math.max(0, Math.min(1, num)) : null;
      const exhausted = valid && rf <= 0;
      const rounded = valid ? Math.round((1 - rf) * 100) : null;
      const percent = !valid ? null : (!exhausted && rounded >= 100 ? 99 : rounded);
      const ts = b.reset_time ? Date.parse(b.reset_time) : NaN;
      const hasReset = Number.isFinite(ts) && ts >= EPOCH_YEAR_2000;
      const [win, windowMins] = b.window === '5h' || /5h|five.?hour/i.test(b.id || b.name || '') ? ['5 小时额度', 5 * 60]
        : b.window === 'weekly' || /week/i.test(b.id || b.name || '') ? ['每周额度', 7 * 24 * 60]
        : [String(b.name || b.id || '额度')];
      limits.push({
        kind: String(b.id || `${gName}-${win}`),
        name: `${gName} · ${win}`,
        group: windowMins > 24 * 60 ? 'weekly' : 'session',
        ...(windowMins ? { windowMins } : {}), ...(models ? { models } : {}),
        percent,
        exhausted,
        severity: exhausted || (percent ?? 0) >= 90 ? 'critical' : (percent ?? 0) >= 75 ? 'warning' : 'normal',
        resetsAt: hasReset ? new Date(ts).toISOString() : null,
        idle: !hasReset && (percent === 0 || percent === null),
      });
    }
  }
  return {
    available: limits.length > 0, plan, limits,
    extraUsage: { enabled: false, utilization: null, spendLimitReached: false }, resets: null,
  };
}

export function detectGeminiFlavor(cfg = {}) {
  const explicit = String(cfg.geminiFlavor || 'auto').trim().toLowerCase();
  if (explicit === 'gemini-cli' || explicit === 'gemini') return 'gemini-cli';
  if (explicit === 'agy' || explicit === 'antigravity') return 'agy';
  if ((cfg.geminiPrefixArgs || []).some((a) => /fake-gemini/i.test(String(a)))) return 'agy';
  const bin = basename(String(cfg.geminiBin || '')).toLowerCase();
  if (/^gemini(?:-cli)?(?:\.(?:js|mjs|cjs|cmd|exe|bat))?$/.test(bin)) return 'gemini-cli';
  return 'agy';
}

export function usesGeminiEnvAuth(cfg = {}, flavor = detectGeminiFlavor(cfg), env = process.env) {
  const mode = String(cfg.geminiAuth || 'auto').trim().toLowerCase();
  if (mode === 'oauth') return false;
  if (['env', 'api-key', 'apikey', 'vertex'].includes(mode)) return true;
  if (cfg.geminiApiKey) return true;
  return flavor === 'gemini-cli' && Boolean(env.GEMINI_API_KEY || env.GOOGLE_API_KEY || env.GOOGLE_GENAI_USE_VERTEXAI);
}

export function buildGeminiEnv(cfg = {}, extra = {}, baseEnv = process.env) {
  const flavor = detectGeminiFlavor(cfg);
  const envAuth = usesGeminiEnvAuth(cfg, flavor, baseEnv);
  const env = sanitizeChildEnv(baseEnv, { NO_COLOR: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '1', ...extra });
  if (!envAuth) {
    for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_GCA']) delete env[key];
    return env;
  }
  if (cfg.geminiApiKey) env.GEMINI_API_KEY = cfg.geminiApiKey;
  const vertex = /^(1|true)$/i.test(String(env.GOOGLE_GENAI_USE_VERTEXAI || '')) || String(cfg.geminiAuth || '').toLowerCase() === 'vertex';
  if (vertex) {
    env.GOOGLE_GENAI_USE_VERTEXAI = 'true';
    if (!env.GOOGLE_CLOUD_PROJECT || !env.GOOGLE_CLOUD_LOCATION) {
      throw new Error('启用 Vertex AI 需要同时配置 GOOGLE_CLOUD_PROJECT 与 GOOGLE_CLOUD_LOCATION');
    }
  }
  return env;
}

export function resolveGeminiMode(session, permissionMode) {
  if (!permissionMode || permissionMode === 'bypassPermissions') return null;
  const candidates = {
    manual: ['default'],
    acceptEdits: ['accept-edits', 'autoEdit', 'default'],
    auto: ['auto', 'accept-edits', 'autoEdit', 'default'],
  }[permissionMode];
  if (!candidates) return null;
  const avail = (session?.modes?.availableModes || []).map((m) => m?.id).filter(Boolean);
  if (!avail.length) return { manual: 'default', acceptEdits: 'accept-edits', auto: 'auto' }[permissionMode] || null;
  const set = new Set(avail);
  return candidates.find((id) => set.has(id)) || null;
}

/** The branch's visible history (with tool notes) within the carry budget: see handoff.js. */
export { historyText } from './handoff.js';

export async function ensureShadowHome(geminiDir, box = '.agy-home') {
  const target = resolve(geminiDir);
  const home = join(target, box);
  const xdgConfig = join(home, '.config');
  const xdgCache = join(home, '.cache');
  await mkdir(xdgConfig, { recursive: true, mode: 0o700 });
  await mkdir(xdgCache, { recursive: true, mode: 0o700 });
  const link = join(home, '.gemini');
  const st = await lstat(link).catch(() => null);
  const dest = st?.isSymbolicLink() ? await readlink(link).catch(() => '') : '';
  if (!st?.isSymbolicLink() || resolve(home, dest) !== target) {
    if (st) await rm(link, { recursive: true, force: true });
    await symlink(target, link, 'dir');
  }
  return { home, xdgConfig, xdgCache };
}

export function geminiSessionPlan(conv, parentId, cwd = null, account = null, machine = null, provider = 'gemini') {
  const prior = pathTo(conv, parentId).filter((m) => m.role === 'assistant').at(-1);
  if (prior?.provider !== provider || !prior.geminiPersistent || !prior.geminiSessionId) return { mode: 'new' };
  // Never resume a session whose last turn was stopped/errored before completing: the CLI may not
  // have persisted the aborted user turn, so starting fresh with visible history preserves context.
  if (prior.status && prior.status !== 'done') return { mode: 'new' };
  if ((prior.account || null) !== (account || null)) return { mode: 'new' };
  // Sessions live on the computer that ran them (remote-runtimes.js).
  if ((prior.machine || null) !== (machine || null)) return { mode: 'new' };
  if (cwd && prior.cwd && prior.cwd !== cwd) return { mode: 'new' };
  if (conv.tips?.[`${provider}:${prior.geminiSessionId}`] === prior.id) {
    return { mode: 'resume', sessionId: prior.geminiSessionId };
  }
  return { mode: 'new' };
}

export function geminiContext(msg) {
  const c = msg?.geminiContext;
  if (!c || !c.maxTokens) return null;
  const totalTokens = c.totalTokens || 0;
  return {
    totalTokens, maxTokens: c.maxTokens, percentage: Math.round((totalTokens / c.maxTokens) * 100),
    model: msg.modelUsed || msg.requested?.model || null, categories: [],
  };
}

export function acpContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return content.map((p) => {
    if (p.type === 'text') return { type: 'text', text: p.text };
    if (p.type === 'image' && p.source?.type === 'base64') return { type: 'image', data: p.source.data, mimeType: p.source.media_type };
    throw new Error('Antigravity 暂不支持这个附件格式，请改用文本或图片');
  });
}

export function normalizeAcpTool(u = {}) {
  const title = String(u.title || '').trim();
  const kind = String(u.kind || '').trim().toLowerCase();
  const input = u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : {};
  const loc = Array.isArray(u.locations) && u.locations[0]?.path ? String(u.locations[0].path) : '';
  const mcpMatch = title.match(/^mcp__[\w-]+__[\w-]+$/)
    ? title
    : (() => {
      const m = title.match(/^(assistant-media|assistant-tasks|browseros-neo)\s*(?::|\/|·|\s)\s*([\w-]+)$/i);
      return m ? `mcp__${m[1].toLowerCase()}__${m[2]}` : null;
    })();
  let name = mcpMatch;
  if (!name) {
    if (kind === 'execute' || input.command || input.CommandLine) name = 'Bash';
    else if (kind === 'read') name = 'Read';
    else if (kind === 'edit' || kind === 'delete' || kind === 'move') name = 'Edit';
    else if (kind === 'search') name = 'Grep';
    else if (kind === 'fetch') name = 'WebFetch';
    else name = title || u.kind || 'Tool';
  }
  const cmd = String(input.command || input.CommandLine || '').trim();
  const filePath = loc || String(input.file_path || input.Path || input.path || '').trim();
  let summary = '';
  if (name === 'Bash') summary = title && title !== 'Bash' && title !== cmd ? title : cmd.split('\n', 1)[0];
  else if (name === 'Read' || name === 'Edit') summary = filePath || title;
  else if (name === 'Grep') summary = String(input.pattern || input.Query || input.query || title);
  else if (name === 'WebFetch') summary = String(input.url || input.Url || title);
  else summary = String(input.reason || input.url || title).trim();
  summary = clipStr(summary, 180);
  if (summary === name) summary = '';
  else if (name === 'Bash' && cmd.length > summary.length) summary = structuredClone(summary);
  const detail = name === 'Bash' && cmd
    ? clipStr(cmd, 4000)
    : Object.keys(input).length
      ? clipStr(safeAcpJson(input), 4000)
      : (filePath ? `文件：${filePath}` : '');
  return { name, summary, detail };
}

export function acpToolOutput(content) {
  if (!content) return '';
  if (typeof content === 'string') return clipStr(content);
  if (!Array.isArray(content)) return clipStr(safeAcpJson(content));
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && item.text) parts.push(item.text);
    else if (item.type === 'content' && item.content?.type === 'text' && item.content.text) parts.push(item.content.text);
    else if (item.type === 'diff' && item.path) parts.push(`修改文件：${item.path}`);
    else parts.push(safeAcpJson(item));
  }
  return clipStr(parts.join('\n'));
}
