// Translates Claude Code `--output-format stream-json` messages into the parts of one
// assistant message. Only user-facing content is kept: text, a one-line note per tool
// call, and its outcome. Thinking, raw tool output and protocol noise are dropped.

import { textSlice } from './retained-text.js';
import { buildContextMeter, createMeterEmitter, extractClaudeStepTokens } from './context-meter.js';

const clip = (s, n) => {
  const str = String(s ?? '').replace(/\s+/g, ' ').trim();
  return str.length > n ? `${textSlice(str, 0, n - 1)}…` : str;
};

export function summarizeTool(name, input = {}) {
  switch (name) {
    case 'Bash': {
      if (input.description) return clip(input.description, 140);
      const cmd = String(input.command || '');
      const line = cmd.split('\n', 1)[0];
      const summary = clip(line, 140);
      return line.length < cmd.length ? structuredClone(summary) : summary;
    }
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': return clip(input.file_path, 140);
    case 'NotebookEdit': return clip(input.notebook_path, 140);
    case 'Glob': case 'Grep': return clip(input.pattern, 140);
    case 'WebFetch': return clip(input.url, 140);
    case 'WebSearch': return clip(input.query, 140);
    case 'Agent': case 'Task': return clip(input.description, 140);
    default:
      if (name?.startsWith('mcp__browseros-neo__')) {
        return clip(input.reason || input.url || input.name || (input.kind && input.ref ? `${input.kind} ${input.ref}` : input.kind) || input.action || input.pattern || '', 140);
      }
      return '';
  }
}

const DETAIL_LIMIT = 4000;
const cut = (s) => (s.length > DETAIL_LIMIT ? `${textSlice(s, 0, DETAIL_LIMIT)}\n…（已截断）` : s);

/** Full enough for an honest allow/deny decision. */
export function approvalDetail(name, input = {}) {
  switch (name) {
    case 'Bash': return cut(String(input.command ?? ''));
    case 'Write': return cut(`文件：${input.file_path}\n\n${input.content ?? ''}`);
    case 'Edit': return cut(`文件：${input.file_path}\n\n— 原内容 —\n${input.old_string ?? ''}\n\n— 新内容 —\n${input.new_string ?? ''}`);
    default: return cut(JSON.stringify(input, null, 2));
  }
}

const OUTPUT_LIMIT = 16000;
/** Head and tail of a long tool output (the end usually holds the error or the result). */
function clipOutput(text) {
  if (text.length <= OUTPUT_LIMIT) return text;
  const half = OUTPUT_LIMIT / 2;
  return `${textSlice(text, 0, half)}\n…（中间省略 ${text.length - OUTPUT_LIMIT} 个字符）…\n${textSlice(text, -half)}`;
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((c) => c?.type === 'text').map((c) => c.text || '').join('\n');
}

/** Shorter input view for the collapsible activity list. */
export function toolDetail(name, input = {}) {
  const full = approvalDetail(name, input);
  return full.length > 1500 ? `${textSlice(full, 0, 1500)}\n…（已截断）` : full;
}

/** Structured diff metadata for Edit/Write/MultiEdit tools so the UI renders line-level diffs. */
export function toolDiff(name, input = {}) {
  const cap = (s) => (typeof s === 'string' ? textSlice(s, 0, 8000) : '');
  if (name === 'Edit' && (input.old_string !== undefined || input.new_string !== undefined)) {
    return { filePath: String(input.file_path || ''), oldText: cap(input.old_string || ''), newText: cap(input.new_string || '') };
  }
  if (name === 'Write' && typeof input.content === 'string') {
    return { filePath: String(input.file_path || ''), oldText: '', newText: cap(input.content) };
  }
  if (name === 'MultiEdit' && Array.isArray(input.edits) && input.edits.length) {
    const first = input.edits[0];
    return { filePath: String(input.file_path || ''), oldText: cap(first?.old_string || ''), newText: cap(first?.new_string || '') };
  }
  return null;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * Cost and tokens of one CLI process (one reply), from its `result`. The CLI prices usage at
 * API list rates; on a subscription login this is an estimate, not a charge.
 */
export function runUsage(result, preferredModel = null) {
  const t = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const byModel = result?.modelUsage || {};
  let contextWindow = preferredModel && byModel[preferredModel] ? num(byModel[preferredModel].contextWindow) : null;
  for (const [k, u] of Object.entries(byModel)) {
    t.inputTokens += num(u.inputTokens) || 0;
    t.outputTokens += num(u.outputTokens) || 0;
    t.cacheReadTokens += num(u.cacheReadInputTokens) || 0;
    t.cacheWriteTokens += num(u.cacheCreationInputTokens) || 0;
    if (!contextWindow && preferredModel && k.startsWith(preferredModel)) contextWindow = num(u.contextWindow);
  }
  if (!contextWindow) {
    for (const u of Object.values(byModel)) contextWindow = Math.max(contextWindow ?? 0, num(u.contextWindow) ?? 0) || null;
  }
  return { costUsd: num(result?.total_cost_usd), ...t, contextWindow, durationMs: num(result?.duration_ms) };
}

export class StreamTranslator {
  /**
   * @param {object} message assistant message whose `parts` array is mutated in place
   * @param {(event: object) => void} emit receives `part` / `text` events
   */
  constructor(message, emit, { initialContextWindow = null, onContextWindow = null } = {}) {
    this.msg = message;
    this.emit = emit;
    this.apiMessageId = null;
    this.streamed = new Set();
    this.toolIndex = new Map();
    this.sessionId = null;
    this.result = null;
    this.tailUuid = null;
    this.model = null;
    this.compactIndex = null;
    this.compactBoundaries = [];
    this.contextWindow = num(initialContextWindow);
    this.lastStepMsgId = null;
    this.lastStepContext = null;
    this.onContextWindow = onContextWindow;
    this.emitMeter = createMeterEmitter(emit);
  }

  /** Everything besides the message itself that the next event depends on, as plain JSON. */
  snapshot() {
    const r = this.result;
    return {
      apiMessageId: this.apiMessageId, textMessageId: this.textMessageId || null,
      streamed: [...this.streamed].slice(-20), toolIndex: [...this.toolIndex],
      sessionId: this.sessionId, tailUuid: this.tailUuid, model: this.model, compactIndex: this.compactIndex,
      compactBoundaries: this.compactBoundaries,
      contextWindow: this.contextWindow, lastStepMsgId: this.lastStepMsgId, lastStepContext: this.lastStepContext,
      result: r && {
        subtype: r.subtype, is_error: r.is_error, result: String(r.result ?? '').slice(0, 2000),
        permission_denials: (r.permission_denials || []).map((d) => ({ tool_name: d.tool_name })),
      },
    };
  }

  restore({ streamed = [], toolIndex = [], ...rest } = {}) {
    Object.assign(this, rest, { streamed: new Set(streamed), toolIndex: new Map(toolIndex) });
  }

  recordStepUsage(usage, msgId = null, source = 'stream') {
    const totalTokens = extractClaudeStepTokens(usage);
    if (!totalTokens) return;
    if (msgId && msgId === this.lastStepMsgId && this.lastStepContext && totalTokens <= this.lastStepContext.totalTokens) return;
    this.lastStepMsgId = msgId || this.lastStepMsgId;
    this.lastStepContext = {
      totalTokens, maxTokens: this.contextWindow || null, source,
      inputTokens: num(usage.input_tokens) || 0,
      cacheReadTokens: num(usage.cache_read_input_tokens) || 0,
      cacheWriteTokens: num(usage.cache_creation_input_tokens) || 0,
      outputTokens: num(usage.output_tokens) || 0,
    };
    this.syncClaudeContext(true);
  }

  syncClaudeContext(live, force = false) {
    if (!this.lastStepContext) return;
    const max = this.contextWindow || this.lastStepContext.maxTokens || null;
    this.lastStepContext.maxTokens = max;
    this.msg.claudeContext = { ...this.lastStepContext };
    if (max > 0 && !this.msg.machine) {
      this.emitMeter(buildContextMeter({
        state: this.lastStepContext.source === 'compact_boundary' ? 'compacted' : 'ready',
        provider: 'claude', machine: this.msg.machine || null, model: this.model || this.msg.modelUsed || null,
        usedTokens: this.lastStepContext.totalTokens, maxTokens: max, canCompact: !live, live, precision: 'stream',
      }), force);
    }
  }

  /** The model the runtime reports, which may differ from the one requested. */
  noteModel(model) {
    if (!model || model === this.model || model === '<synthetic>') return;
    this.model = model;
    this.msg.modelUsed = model;
    this.emit({ type: 'meta', modelUsed: model });
  }

  pushPart(part) {
    const index = this.msg.parts.push(part) - 1;
    this.emit({ type: 'part', index, part: structuredClone(part) });
    return index;
  }

  updatePart(index) {
    this.emit({ type: 'part', index, part: structuredClone(this.msg.parts[index]) });
  }

  /** Text from another API message (a later turn of the same reply) starts a new paragraph. */
  appendText(text, messageId = null) {
    if (!text) return;
    let index = this.msg.parts.length - 1;
    const sameMessage = !messageId || !this.textMessageId || messageId === this.textMessageId;
    if (this.msg.parts[index]?.type !== 'text' || !sameMessage) index = this.pushPart({ type: 'text', text: '' });
    if (messageId) this.textMessageId = messageId;
    this.msg.parts[index].text += text;
    this.emit({ type: 'text', index, delta: text });
  }

  /** More of the text at `index`, which other parts may have followed by now. */
  extendText(index, delta) {
    this.msg.parts[index].text += delta;
    this.emit({ type: 'text', index, delta });
  }

  handle(m) {
    // Subagent internals are not part of the main reply.
    if (m.parent_tool_use_id) return;
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          if (m.session_id) this.sessionId = m.session_id;
          this.noteModel(m.model);
        } else if (m.subtype === 'status' || m.subtype === 'compact_boundary') {
          this.onCompact(m);
        }
        break;
      case 'stream_event': this.onStreamEvent(m.event || {}); break;
      case 'assistant':
        if (m.uuid) this.tailUuid = m.uuid;
        this.noteModel(m.message?.model);
        this.onAssistant(m.message || {});
        break;
      case 'user':
        // After /compact the CLI replays its "Compacted" output; that entry is the session's new
        // tail, so a later branch can fork from the compacted state.
        if (this.compactIndex !== null && m.isReplay && m.uuid) this.tailUuid = m.uuid;
        this.onUser(m.message || {});
        break;
      case 'result':
        this.result = m;
        if (m.session_id) this.sessionId = m.session_id;
        // Local commands (e.g. /compact) report their outcome only here.
        if (m.local_command && m.result && !this.msg.parts.some((x) => x.type === 'text')) this.appendText(String(m.result));
        this.msg.usage = runUsage(m, this.model);
        if (this.msg.usage.contextWindow) {
          this.contextWindow = this.msg.usage.contextWindow;
          this.onContextWindow?.(this.model, this.contextWindow);
        }
        this.syncClaudeContext(false, true);
        this.emit({ type: 'meta', usage: this.msg.usage });
        if (this.compactIndex !== null && this.msg.parts[this.compactIndex].state === 'running') {
          this.msg.parts[this.compactIndex].state = m.is_error ? 'failed' : 'done';
          this.updatePart(this.compactIndex);
        }
        break;
      default: break;
    }
  }

  /** One part per cycle. A long reply may cross several boundaries. */
  onCompact(m) {
    const boundary = m.subtype === 'compact_boundary';
    if (boundary && m.uuid) {
      if (this.compactBoundaries.includes(m.uuid)) return;
      this.compactBoundaries.push(m.uuid);
    }
    if (this.compactIndex !== null && this.msg.parts[this.compactIndex].state !== 'running') {
      if (!boundary && m.status !== 'compacting') return;
      this.compactIndex = null;
    }
    if (m.subtype === 'status' && m.status === 'compacting') {
      if (this.compactIndex === null) this.compactIndex = this.pushPart({ type: 'compact', state: 'running' });
      return;
    }
    if (this.compactIndex === null) {
      if (m.subtype !== 'compact_boundary' && !m.compact_result) return;
      this.compactIndex = this.pushPart({ type: 'compact', state: 'running' });
    }
    const part = this.msg.parts[this.compactIndex];
    if (m.subtype === 'compact_boundary') {
      const meta = m.compact_metadata || {};
      Object.assign(part, {
        state: 'done', trigger: meta.trigger === 'auto' ? 'auto' : 'manual',
        preTokens: num(meta.pre_tokens), postTokens: num(meta.post_tokens), durationMs: num(meta.duration_ms),
      });
      if (m.uuid) this.tailUuid = m.uuid;
      const post = num(meta.post_tokens);
      if (post && post > 0) {
        this.lastStepMsgId = null;
        this.lastStepContext = { totalTokens: post, maxTokens: this.contextWindow || null, source: 'compact_boundary' };
        this.syncClaudeContext(true, true);
      }
    } else if (m.compact_result && m.compact_result !== 'success') {
      part.state = 'failed';
    } else {
      return;
    }
    this.updatePart(this.compactIndex);
  }

  onStreamEvent(e) {
    if (e.type === 'message_start') {
      this.apiMessageId = e.message?.id || null;
      if (e.message?.model !== '<synthetic>' && e.message?.usage) this.recordStepUsage(e.message.usage, this.apiMessageId);
    }
    if (e.type === 'message_delta' && e.usage && this.lastStepContext && num(e.usage.output_tokens) !== null) {
      const out = num(e.usage.output_tokens);
      if (out > (this.lastStepContext.outputTokens || 0)) {
        this.lastStepContext.totalTokens += out - (this.lastStepContext.outputTokens || 0);
        this.lastStepContext.outputTokens = out;
        this.syncClaudeContext(true);
      }
    }
    if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
      if (this.apiMessageId) this.streamed.add(this.apiMessageId);
      this.appendText(e.delta.text, this.apiMessageId);
    }
  }

  onAssistant(message) {
    if (message.model !== '<synthetic>' && message.usage) this.recordStepUsage(message.usage, message.id);
    for (const block of message.content || []) {
      if (block.type === 'text' && !this.streamed.has(message.id)) {
        this.appendText(block.text, message.id);
      } else if (block.type === 'tool_use' && !this.toolIndex.has(block.id)) {
        const diff = toolDiff(block.name, block.input);
        const index = this.pushPart({
          type: 'tool', id: block.id, name: block.name, summary: summarizeTool(block.name, block.input), state: 'running',
          detail: toolDetail(block.name, block.input), ...(diff ? { diff } : {}), at: new Date().toISOString(),
        });
        this.toolIndex.set(block.id, index);
      }
    }
  }

  onUser(message) {
    if (!Array.isArray(message.content)) return;
    for (const block of message.content) {
      if (block.type !== 'tool_result') continue;
      const index = this.toolIndex.get(block.tool_use_id);
      if (index === undefined) continue;
      const part = this.msg.parts[index];
      part.state = block.is_error ? 'error' : 'done';
      // Commands keep their output for the terminal panel; other tools only their errors.
      if (part.name === 'Bash' || block.is_error) {
        const text = resultText(block.content);
        if (text) part.output = clipOutput(text);
      }
      this.updatePart(index);
    }
  }
}

/** Why Claude Code asks (e.g. a safety check that applies even under bypassPermissions). */
export function decisionReason(req) {
  const r = req.decision_reason;
  const text = typeof r === 'string' ? r : (r && (r.reason || r.message)) || '';
  return String(text).replace(/\s+/g, ' ').trim().slice(0, 300);
}

export function clipError(text) {
  if (!text) return '';
  const s = String(text).trim();
  return s.length > 300 ? `${s.slice(0, 299)}…` : s;
}
