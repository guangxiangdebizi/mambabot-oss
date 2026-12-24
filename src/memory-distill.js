// Periodic & on-demand conversation and user-question distillation engine.
// Inspired by Generative Agents reflection, CoALA episodic->semantic consolidation,
// Mem0 extraction/update, and Zep's raw-episodic preservation invariant: raw chats are
// never altered; structured distilled cards are generated with provenance, secret redaction,
// and optional AI deep semantic consolidation on user request.
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { ownParts } from './translate-meta.js';

const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_WINDOW_DAYS = 14;
const MAX_CONVS = 60;
const MAX_QUESTIONS = 18;
const MAX_PREFS = 10;

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g,
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|mbm_[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g,
  /((?:password|passwd|secret|api[_-]?key|access[_-]?token|bearer)\s*[:=]\s*)['"]?[^\s'"]{6,}['"]?/gi,
];

const PREF_RE = /(?:以后记住|请记住|帮我记住|我偏好|我喜欢|我习惯|不要再|千万别|原则上|默认都|prefer|remember that|always use|never use)/i;
const QUESTION_RE = /[?？]|(?:怎么|如何|为啥|为什么|能否|能不能|可不可以|有没有|帮我|请问|what|how|why|can you|could you)/i;
const META_PROMPT_RE = /^(?:请读取我最近的本机使用习惯洞察|请调用 get_behavior_insights|我想自定义一下 MambaBot|请结合当前平台)/;

export function redactSecrets(text) {
  let out = String(text || '');
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m, p1) => (p1 ? `${p1}[REDACTED]` : '[REDACTED]'));
  }
  return out;
}

function cleanUserText(raw) {
  const s = redactSecrets(raw)
    .replace(/```[\s\S]*?```/g, ' [代码片段] ')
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
export function analyzeConversations(conversations, { sinceMs = 0, nowMs = Date.now(), projectsById = new Map() } = {}) {
  const cutoff = sinceMs > 0 ? sinceMs : nowMs - DEFAULT_WINDOW_DAYS * 86400 * 1000;
  const recent = (Array.isArray(conversations) ? conversations : [])
    .filter((c) => c && Date.parse(c.updatedAt || c.createdAt || 0) >= cutoff)
    .slice(0, MAX_CONVS);

  const questions = [];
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
    const prov = conv.settings?.provider || 'claude';
    providers[prov] = (providers[prov] || 0) + 1;
    if (conv.projectId) {
      const pName = projectsById.get(conv.projectId)?.name || conv.projectId.slice(0, 8);
      projectCounts.set(pName, (projectCounts.get(pName) || 0) + 1);
    }

    for (const m of userMsgs) {
      totalUserTurns += 1;
      const clean = cleanUserText(extractTextOfMessage(m));
      if (!clean || clean.length < 6 || META_PROMPT_RE.test(clean)) continue;
      const ts = m.createdAt || conv.updatedAt || '';
      if (PREF_RE.test(clean) && preferences.length < MAX_PREFS) {
        preferences.push({ convId: conv.id, title: conv.title || '未命名对话', text: clean.slice(0, 180), at: ts });
      }
      if ((QUESTION_RE.test(clean) || clean.length >= 16) && questions.length < MAX_QUESTIONS) {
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

  // Deduplicate very similar user questions while keeping newest first
  const seen = new Set();
  const uniqueQuestions = [];
  for (const q of questions) {
    const key = q.text.slice(0, 36).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueQuestions.push(q);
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
    questions: uniqueQuestions.slice(0, 14),
    evidence: evidence.slice(0, 12),
  };
}

function renderQuestionsCard(digest) {
  const dateStr = digest.analyzedAt.slice(0, 10);
  const lines = [
    `> 自动蒸馏窗口：${digest.windowFrom.slice(0, 10)} ~ ${dateStr} · 扫描 ${digest.conversationsScanned} 个对话 / ${digest.totalUserTurns} 条提问`,
    '',
  ];
  if (digest.preferences.length) {
    lines.push('### 近期明确提到的偏好与要求');
    for (const p of digest.preferences) {
      lines.push(`- ${p.text}（来源：${p.title}）`);
    }
    lines.push('');
  }
  lines.push('### 近期关注与高频提问摘要');
  if (digest.questions.length) {
    for (const q of digest.questions) {
      lines.push(`- **[${q.provider}] ${q.title}**：${q.text}`);
    }
  } else {
    lines.push('- 当前窗口内暂无新的实质提问。');
  }
  return lines.join('\n');
}

function renderPulseCard(digest) {
  const provText = Object.entries(digest.providers)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} × ${v}`)
    .join('、') || '暂无';
  const lines = [
    `> 更新时间：${digest.analyzedAt.slice(0, 16).replace('T', ' ')} UTC · 活跃对话 ${digest.conversationsScanned} 个`,
    '',
    `- **跨模型/厂商使用分布**：${provText}`,
  ];
  if (digest.topProjects.length) {
    lines.push(`- **近期活跃项目**：${digest.topProjects.map((p) => `${p.name}（${p.count}）`).join('、')}`);
  }
  lines.push('- **协作提示**：多端或切换 AI 厂商时可先查阅 `distilled-user-questions` 与相关项目卡片，保持上下文连贯。');
  return lines.join('\n');
}

export class MemoryDistiller {
  constructor({ dataDir, store, projects, hub, getMemoryConfig, onChange = () => {}, log = console, now = () => Date.now() }) {
    this.statePath = join(dataDir, 'memory', 'distill-state.json');
    this.store = store;
    this.projects = projects;
    this.hub = hub;
    this.getMemoryConfig = getMemoryConfig;
    this.onChange = onChange;
    this.log = log;
    this.now = now;
    this.state = {
      lastDistilledAt: 0,
      lastRunIso: null,
      totalRuns: 0,
      lastStats: null,
      aiReviewPending: false,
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
    return {
      ...this.state,
      running: this.running,
      autoDistill: cfg.enabled !== false && cfg.autoDistill !== false,
      distillDays: days,
      nextDueAt,
    };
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
      const digest = analyzeConversations(this.store?.list?.() || [], { sinceMs, nowMs, projectsById });
      if (!force && digest.totalUserTurns === 0) {
        return { skipped: true, reason: 'no_new_turns', status: this.status() };
      }

      const written = [];
      if (digest.totalUserTurns > 0 || force) {
        const qCard = await this.hub.upsert({
          id: 'distilled-user-questions',
          title: '近期用户提问与偏好蒸馏',
          kind: 'distilled',
          scope: 'shared',
          status: 'active',
          tags: ['auto-distill', 'questions', 'preferences'],
          body: renderQuestionsCard(digest),
          evidence: digest.evidence,
        }, { source: 'distill', actor: `distill:${trigger}`, provider: 'mambabot', device: this.hub.nodeId });
        written.push(qCard.card.id);

        if (digest.conversationsScanned > 0) {
          const pCard = await this.hub.upsert({
            id: 'distilled-workspace-pulse',
            title: '跨模型工作脉络与项目摘要',
            kind: 'distilled',
            scope: 'shared',
            status: 'active',
            tags: ['auto-distill', 'workspace', 'multi-agent'],
            links: ['distilled-user-questions'],
            body: renderPulseCard(digest),
            evidence: digest.evidence,
          }, { source: 'distill', actor: `distill:${trigger}`, provider: 'mambabot', device: this.hub.nodeId });
          written.push(pCard.card.id);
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
