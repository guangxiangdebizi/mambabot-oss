// Periodic & on-demand conversation and user-question distillation engine.
// Inspired by Generative Agents reflection, CoALA episodic->semantic consolidation,
// Mem0 extraction/update, and Zep's raw-episodic preservation invariant: raw chats are
// never altered; structured distilled cards are generated with provenance, secret redaction,
// and optional AI deep semantic consolidation on user request.
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { MAX_BODY_BYTES } from './memory-hub.js';
import { isOwnTitle, memoryTexts } from './memory-texts.js';
import { isAgent } from './runtimes.js';
import { ownParts } from './translate-meta.js';

const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_WINDOW_DAYS = 14;
const MAX_CONVS = 60;
const MAX_QUESTIONS = 14;
const MAX_PREFS = 10;

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g,
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|mbm_[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g,
  /((?:password|passwd|secret|api[_-]?key|access[_-]?token|bearer)\s*[:=]\s*)['"]?[^\s'"]{6,}['"]?/gi,
];

// Exclude only the 不要再 inside 要不要再. Another clause may still state a preference.
const PREF_RE = /(?:以后记住|请记住|帮我记住|我偏好|我喜欢|我习惯|(?<!要 ?)不要再|千万别|原则上|默认都|prefer|remember that|always use|never use)/i;
const QUESTION_RE = /[?？]|(?:怎么|如何|为啥|为什么|能否|能不能|可不可以|有没有|要 ?不要再|帮我|请问|what|how|why|can you|could you)/i;
const META_PROMPT_RE = /^(?:请读取我最近的本机使用习惯洞察|请调用 get_behavior_insights|我想自定义一下 MambaBot|请结合当前平台)/;

export function redactSecrets(text) {
  let out = String(text || '');
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m, p1) => (p1 ? `${p1}[REDACTED]` : '[REDACTED]'));
  }
  return out;
}

function cleanUserText(raw, texts) {
  const s = redactSecrets(raw)
    .replace(/```[\s\S]*?```/g, ` ${texts.code} `)
    .replace(/<[^>]{1,40}>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

function extractTextOfMessage(msg) {
  if (typeof msg?.text === 'string' && msg.text.trim()) return msg.text;
  if (Array.isArray(msg?.parts)) {
    return ownParts(msg).filter((p) => p?.type === 'text' && p.text).map((p) => p.text).join('\n');
  }
  return '';
}

/**
 * Pure deterministic distillation over recent conversations.
 * Produces structured user-question highlights, preference cues, active topics,
 * and cross-provider activity metrics without consuming any LLM quota.
 */
export function analyzeConversations(conversations, { sinceMs = 0, nowMs = Date.now(), projectsById = new Map(), texts = memoryTexts() } = {}) {
  const cutoff = sinceMs > 0 ? sinceMs : nowMs - DEFAULT_WINDOW_DAYS * 86400 * 1000;
  const recent = (Array.isArray(conversations) ? conversations : [])
    .filter((c) => c && Date.parse(c.updatedAt || c.createdAt || 0) >= cutoff)
    .slice(0, MAX_CONVS);

  const questions = [];
  const seenQuestions = new Set();
  const preferences = [];
  const providers = {};
  const projectCounts = new Map();
  const evidence = [];
  let totalUserTurns = 0;

  for (const conv of recent) {
    const msgs = Array.isArray(conv.messages) ? conv.messages : [];
    const userMsgs = msgs.filter((m) => m?.role === 'user');
    if (!userMsgs.length) continue;
    evidence.push(conv.id);
    const prov = isAgent(conv.settings) ? '外部智能体' : conv.settings?.provider || 'claude';
    providers[prov] = (providers[prov] || 0) + 1;
    if (conv.projectId) {
      const pName = projectsById.get(conv.projectId)?.name || conv.projectId.slice(0, 8);
      projectCounts.set(pName, (projectCounts.get(pName) || 0) + 1);
    }

    totalUserTurns += userMsgs.length;
    for (const m of userMsgs) {
      if (preferences.length >= MAX_PREFS && questions.length >= MAX_QUESTIONS) break;
      const clean = cleanUserText(extractTextOfMessage(m), texts);
      if (!clean || clean.length < 6 || META_PROMPT_RE.test(clean)) continue;
      const ts = m.createdAt || conv.updatedAt || '';
      if (preferences.length < MAX_PREFS && PREF_RE.test(clean)) {
        preferences.push({ convId: conv.id, title: conv.title || texts.untitled, text: clean.slice(0, 180), at: ts });
      }
      if (questions.length < MAX_QUESTIONS && (clean.length >= 16 || QUESTION_RE.test(clean))) {
        const key = clean.slice(0, 36).toLowerCase();
        if (seenQuestions.has(key)) continue;
        seenQuestions.add(key);
        questions.push({
          convId: conv.id,
          title: (conv.title || clean.slice(0, 28)).trim(),
          text: clean.slice(0, 160),
          provider: prov,
          at: ts,
        });
      }
    }
  }

  const topProjects = [...projectCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, count]) => ({ name, count }));

  return {
    windowFrom: new Date(cutoff).toISOString(),
    analyzedAt: new Date(nowMs).toISOString(),
    conversationsScanned: recent.length,
    totalUserTurns,
    providers,
    topProjects,
    preferences,
    questions,
    evidence: evidence.slice(0, 12),
  };
}

function renderQuestionsCard(digest, t) {
  const lines = [t.window(digest.windowFrom.slice(0, 10), digest.analyzedAt.slice(0, 10), digest.conversationsScanned, digest.totalUserTurns), ''];
  if (digest.preferences.length) lines.push(t.preferences, ...digest.preferences.map((p) => t.preference(p.text, p.title)), '');
  lines.push(t.questions, ...(digest.questions.length ? digest.questions.map((q) => t.question(q.provider, q.title, q.text)) : [t.noQuestions]));
  return lines.join('\n');
}

function renderPulseCard(digest, t) {
  const services = Object.entries(digest.providers).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} × ${v}`);
  return [
    t.updated(digest.analyzedAt.slice(0, 16).replace('T', ' '), digest.conversationsScanned), '',
    t.services(services), ...(digest.topProjects.length ? [t.projects(digest.topProjects)] : []), t.hint,
  ].join('\n');
}

/**
 * What somebody else wrote into `card` before and after its digest, whose text at the last run was
 * `written`. Lines put into the digest itself count as standing after it.
 */
function additions(card, written) {
  const body = card?.body || '';
  // Cards from before this was kept track of: the distiller's own if it was the last to write them.
  const was = written ?? (card?.provenance?.source === 'distill' ? body : '');
  const at = was ? body.indexOf(was) : -1;
  if (at >= 0) return [body.slice(0, at), body.slice(at + was.length)];
  const digest = new Set(was.split('\n'));
  const added = body.split('\n').filter((l) => l.trim() && !digest.has(l));
  return ['', added.length ? `\n\n${added.join('\n')}` : ''];
}

/** As many whole lines of `text` as go into `bytes`. */
function fit(text, bytes) {
  const lines = text.trim().split('\n');
  while (lines.length && Buffer.byteLength(lines.join('\n')) > bytes) lines.pop();
  return lines.join('\n').trim();
}

export class MemoryDistiller {
  /** @param texts  () => memoryTexts of the reply language set now */
  constructor({ dataDir, store, projects, hub, getMemoryConfig, texts = () => memoryTexts(), onChange = () => {}, log = console, now = () => Date.now() }) {
    this.statePath = join(dataDir, 'memory', 'distill-state.json');
    this.store = store;
    this.projects = projects;
    this.hub = hub;
    this.getMemoryConfig = getMemoryConfig;
    this.texts = texts;
    this.onChange = onChange;
    this.log = log;
    this.now = now;
    this.state = {
      lastDistilledAt: 0,
      lastRunIso: null,
      totalRuns: 0,
      lastStats: null,
      aiReviewPending: false,
      cards: {}, // id -> the digest last written into that card
    };
    this.timer = null;
    this.running = false;
  }

  async load() {
    this.state = { ...this.state, ...(await readJson(this.statePath, {})) };
  }

  async saveState() {
    await writeJsonAtomic(this.statePath, this.state);
  }

  status() {
    const cfg = this.getMemoryConfig?.() || {};
    const days = Number.isFinite(cfg.distillDays) ? cfg.distillDays : 3;
    const nextDueAt = cfg.enabled !== false && cfg.autoDistill !== false && days > 0 && this.state.lastDistilledAt
      ? new Date(this.state.lastDistilledAt + days * 86400 * 1000).toISOString()
      : null;
    const { cards, ...state } = this.state;
    return {
      ...state,
      running: this.running,
      autoDistill: cfg.enabled !== false && cfg.autoDistill !== false,
      distillDays: days,
      nextDueAt,
    };
  }

  /**
   * Writes one distilled card: its digest is new each time, and in the language set now. The id
   * stays, so there is one card whatever the language, and so does what the owner made of it: a
   * title of their own, whom it is shared with, tags, and text added to it, which the digest makes
   * room for.
   */
  async write(id, titleKey, digest, { tags, links, evidence }, trigger) {
    this.hub.refreshNative();
    const card = this.hub.get(id);
    const [before, after] = additions(card, this.state.cards?.[id]);
    const text = fit(digest, MAX_BODY_BYTES - Buffer.byteLength(before + after));
    await this.hub.upsert({
      id, title: card && !isOwnTitle(titleKey, card.title) ? card.title : this.texts()[titleKey],
      kind: 'distilled', status: 'active', body: `${before}${text}${after}`, evidence, ...(card ? {} : { scope: 'shared', tags, links }),
    }, { source: 'distill', actor: `distill:${trigger}`, provider: 'mambabot', device: this.hub.nodeId });
    this.state.cards = { ...this.state.cards, [id]: text };
    await this.saveState();
    return id;
  }

  /** Runs local structural distillation and writes/updates distilled cards in MemoryHub. */
  async run({ force = false, trigger = 'manual' } = {}) {
    if (this.running) return { skipped: true, reason: 'already_running', status: this.status() };
    const cfg = this.getMemoryConfig?.() || {};
    if (!force && (cfg.enabled === false || cfg.autoDistill === false)) {
      return { skipped: true, reason: 'disabled', status: this.status() };
    }
    this.running = true;
    try {
      const nowMs = this.now();
      const projectsById = new Map((this.projects?.list?.() || []).map((p) => [p.id, p]));
      const sinceMs = force ? nowMs - DEFAULT_WINDOW_DAYS * 86400 * 1000 : Math.max(this.state.lastDistilledAt || 0, nowMs - DEFAULT_WINDOW_DAYS * 86400 * 1000);
      const texts = this.texts();
      const digest = analyzeConversations(this.store?.list?.() || [], { sinceMs, nowMs, projectsById, texts });
      if (!force && digest.totalUserTurns === 0) {
        return { skipped: true, reason: 'no_new_turns', status: this.status() };
      }

      const written = [];
      if (digest.totalUserTurns > 0 || force) {
        const { evidence } = digest;
        written.push(await this.write('distilled-user-questions', 'questionsTitle', renderQuestionsCard(digest, texts), { tags: ['auto-distill', 'questions', 'preferences'], evidence }, trigger));
        if (digest.conversationsScanned > 0) {
          written.push(await this.write('distilled-workspace-pulse', 'pulseTitle', renderPulseCard(digest, texts), { tags: ['auto-distill', 'workspace', 'multi-agent'], links: ['distilled-user-questions'], evidence }, trigger));
        }
      }

      this.state = {
        lastDistilledAt: nowMs,
        lastRunIso: new Date(nowMs).toISOString(),
        totalRuns: (this.state.totalRuns || 0) + 1,
        lastStats: {
          conversationsScanned: digest.conversationsScanned,
          totalUserTurns: digest.totalUserTurns,
          questionsExtracted: digest.questions.length,
          preferencesExtracted: digest.preferences.length,
          written,
        },
        aiReviewPending: digest.questions.length > 0 || digest.preferences.length > 0,
        cards: this.state.cards,
      };
      await this.saveState();
      this.onChange();
      return { skipped: false, written, digest, status: this.status() };
    } finally {
      this.running = false;
    }
  }

  async tick() {
    const cfg = this.getMemoryConfig?.() || {};
    if (cfg.enabled === false || cfg.autoDistill === false) return;
    const days = Number.isFinite(cfg.distillDays) ? cfg.distillDays : 3;
    if (days <= 0) return;
    const intervalMs = days * 86400 * 1000;
    if (this.state.lastDistilledAt && this.now() - this.state.lastDistilledAt < intervalMs) return;
    try {
      const res = await this.run({ force: false, trigger: 'schedule' });
      if (!res.skipped) this.log.info?.(`记忆自动蒸馏完成：扫描 ${res.digest.conversationsScanned} 个对话`);
    } catch (err) {
      this.log.warn?.('记忆自动蒸馏失败', err.message);
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick(); }, CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}

export const DISTILL_TOOL = {
  name: 'memory_distill_status',
  description: '查看 MambaBot 定时对话蒸馏的最新状态、上次蒸馏时间与提取到的近期问题/偏好统计，便于结合 memory_read("distilled-user-questions") 进一步做语义提炼与合并。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};
