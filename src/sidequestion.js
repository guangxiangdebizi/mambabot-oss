import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { claudeEnv } from './claude-accounts.js';
import { summarizeTool } from './stream.js';
import { CodexClient } from './codex.js';
import { AcpClient, normalizeAcpTool, resolveGeminiSelection } from './gemini.js';
import { languageRule } from './reply-language.js';

const TIMEOUT_MS = 3 * 60 * 1000;
const MAX_PROGRESS = 24000;
const MAX_ANSWER = 60000;
const MAX_SIDE_HISTORY = 8000;
const MAX_SIDE_TURNS = 6;
const MAX_TOOLS_SHOWN = 12;
const MAX_PER_CHAT = 50;
const MAX_ACTIVE = 2;

const readOnlyPrompt = (language) => [
  '这是所有者在 MambaBot 网页上的旁路提问（/btw）。主任务可能正在另一个进程里运行，你不能影响主任务，也不要替主任务做修改。',
  `直接回答当前问题，${languageRule(language, { verb: '' })}当前为「只读查文件」模式：不要修改任何文件，不要运行命令；需要时可用 Read、Grep、Glob 查看文件。`,
  '这次问答不会写进主任务的上下文。',
];

const inspectPrompt = (language) => [
  '这是所有者在 MambaBot 网页上的旁路提问（/btw）。主任务可能正在另一个进程里运行，你绝不能改动主任务的文件或状态。',
  `直接回答当前问题，${languageRule(language, { verb: '' })}当前为「可跑检查命令」模式：你可以读取文件，也可以运行只读检查命令（如 ps、ss、lsof、df、free、tail、grep、find、git status、git diff、git log 等）来核查状态；严禁修改、创建、删除任何文件或停止/重启进程。`,
  '这次问答不会写进主任务的上下文。',
];

const SAFE_BINS = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'wc', 'stat', 'file',
  'du', 'df', 'free', 'uptime', 'uname', 'pwd', 'whoami', 'id', 'which', 'whereis', 'ps',
  'pgrep', 'ss', 'lsof', 'netstat', 'date', 'realpath', 'dirname', 'basename', 'sort', 'uniq',
  'cut', 'tr', 'jq',
]);
const SAFE_GIT = new Set(['status', 'log', 'diff', 'show', 'branch', 'tag', 'rev-parse', 'remote', 'describe', 'shortlog', 'ls-files']);
const FORBIDDEN_RE = /(?:^|[\s;|&])(?:sudo|su|rm|rmdir|mv|cp|dd|mkfs|chmod|chown|chgrp|ln|touch|mkdir|truncate|tee|kill|pkill|killall|reboot|shutdown|nohup|setsid)\b|`|\$\(/i;

/** Hard allowlist check for read-only shell inspection commands in `/btw` `allowTools` mode. */
export function isSafeInspectionCommand(raw) {
  const cmd = String(raw || '').trim();
  if (!cmd || cmd.length > 1000 || cmd.includes('\n') || FORBIDDEN_RE.test(cmd)) return false;
  // Strip harmless stderr redirects (`2>&1`, `2>/dev/null`), then forbid any remaining `>` redirection.
  const stripped = cmd.replace(/\b2>&1\b/g, '').replace(/\b[12]?>\s*\/dev\/null\b/g, '');
  if (/[<>]/.test(stripped)) return false;
  const segments = stripped.split(/\s*(?:\|\||&&|\||;)\s*/).filter(Boolean);
  if (!segments.length) return false;
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
    if (!tokens.length) return false;
    const bin = tokens[0].split('/').pop();
    if (bin === 'git') {
      const sub = tokens.slice(1).find((t) => !t.startsWith('-'));
      if (!SAFE_GIT.has(sub || '')) return false;
      continue;
    }
    if (bin === 'systemctl') {
      if (tokens[1] !== 'status' && tokens[1] !== 'is-active') return false;
      continue;
    }
    if (bin === 'tmux') {
      if (!['ls', 'list-sessions', 'list-windows', 'list-panes'].includes(tokens[1] || '')) return false;
      continue;
    }
    if (bin === 'node' || bin === 'python' || bin === 'python3') {
      if (tokens.length !== 2 || !['-v', '--version', '-V'].includes(tokens[1])) return false;
      continue;
    }
    if (bin === 'find' && tokens.some((t) => /^-(?:delete|exec|execdir|ok|fls|fprint|fprintf)$/i.test(t))) return false;
    if (bin === 'sed' && tokens.some((t) => /^-i/.test(t))) return false;
    if (!SAFE_BINS.has(bin)) return false;
  }
  return true;
}

const TOOL_NAMES = {
  Bash: '运行命令', Read: '读取文件', Write: '写入文件', Edit: '编辑文件', MultiEdit: '编辑文件', Glob: '查找文件', Grep: '搜索内容',
  WebFetch: '获取网页', WebSearch: '网络搜索', Agent: '子任务', Task: '子任务', TodoWrite: '更新待办',
};
const STATES = { running: '进行中', done: '完成', error: '失败' };
const clock = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toTimeString().slice(0, 5);
};

export function progressText(userMessage, reply, now = new Date()) {
  const lines = [];
  const userText = (userMessage?.parts || []).map((p) => p.text || '').join('').trim();
  if (userText) lines.push(`所有者这一轮的消息：${userText}`);
  const speaker = reply?.provider === 'gemini' ? 'Antigravity' : reply?.provider === 'codex' ? 'Codex' : 'Claude';
  for (const p of reply?.parts || []) {
    if (p.type === 'text' && p.text?.trim()) lines.push(`${speaker} 说：${p.text.trim()}`);
    else if (p.type === 'tool') {
      const mins = p.state === 'running' && p.at ? Math.floor((now - new Date(p.at)) / 60000) : null;
      lines.push(`- ${TOOL_NAMES[p.name] || p.name}${p.summary ? `：${p.summary}` : ''}（${STATES[p.state] || p.state}${mins ? `，已 ${mins} 分钟` : ''}${p.at ? `，${clock(p.at)} 开始` : ''}）`);
      if (p.name === 'Bash' && p.output) lines.push(`  输出摘录：${p.output.slice(-600).replace(/\s+/g, ' ')}`);
    } else if (p.type === 'followup' && p.text) lines.push(`所有者中途补充：${p.text}`);
    else if (p.type === 'approval') lines.push(`- 授权请求：${p.summary || p.tool}（${p.state}）`);
  }
  for (const q of reply?.queued || []) if (q.text) lines.push(`所有者已排队、${speaker} 还没看到的补充：${q.text}`);
  let text = lines.join('\n');
  if (text.length > MAX_PROGRESS) text = `…（前面省略）\n${text.slice(-MAX_PROGRESS)}`;
  return text;
}

/** Recent completed/stopped side Q&As on this conversation for continuous multi-turn follow-up. */
export function sideHistoryText(conv) {
  const since = conv.btwClearedAt || '';
  const done = (conv.btw || [])
    .filter((b) => (b.status === 'done' || b.status === 'stopped') && b.answer && (!since || (b.createdAt || '') > since))
    .slice(-MAX_SIDE_TURNS);
  if (!done.length) return '';
  let out = done.map((b) => `问：${b.question}\n答：${b.answer.slice(0, 2000)}${b.status === 'stopped' ? ' [已提前停止]' : ''}`).join('\n\n');
  if (out.length > MAX_SIDE_HISTORY) out = `…\n${out.slice(-MAX_SIDE_HISTORY)}`;
  return out;
}

function upsertSideTool(entry, id, name, summary, state = 'running') {
  entry.tools = entry.tools || [];
  let item = entry.tools.find((t) => t.id === id);
  if (!item) {
    item = { id, name, summary: String(summary || '').slice(0, 140), state };
    entry.tools = [...entry.tools, item].slice(-MAX_TOOLS_SHOWN);
  } else {
    if (name) item.name = name;
    if (summary) item.summary = String(summary).slice(0, 140);
    item.state = state;
  }
}

export class SideQuestions {
  constructor({ cfg, log = console, spawnImpl = spawn }) {
    Object.assign(this, { cfg, log, spawnImpl });
    this.claudeDir = () => undefined;
    this.replyLanguage = () => undefined; // prefs.replyLanguage; set by the server
    this.active = new Map(); // btw id -> { child, entry, conv, convId, client?, timer }
    this.onUpdate = null;
  }

  get activeCount() { return [...this.active.values()].filter((a) => a.entry.status === 'running').length; }
  runningFor(convId) { return [...this.active.values()].some((a) => a.convId === convId && a.entry.status === 'running'); }

  ask(conv, {
    question, anchorId, resume, cwd, model, effort, progress, provider = 'claude',
    claudeDir = this.claudeDir(), geminiDir = this.cfg.geminiDir, codexHome = this.cfg.codexHome, codex = null, gemini = null,
    getHistory = () => '', sideHistory = '', allowTools = false,
  }) {
    if (this.runningFor(conv.id)) throw Object.assign(new Error('上一个旁路提问还没有回答完，可点停止或稍等'), { status: 409 });
    if (this.activeCount >= MAX_ACTIVE) throw Object.assign(new Error('同时进行的旁路提问太多，请稍后再试'), { status: 429 });
    const entry = {
      id: randomUUID(), question, answer: '', status: 'running', anchorId: anchorId || null,
      createdAt: new Date().toISOString(), model: model || null, live: Boolean(progress),
      allowTools: Boolean(allowTools), tools: [],
    };
    conv.btw = [...(conv.btw || []), entry].slice(-MAX_PER_CHAT);
    const kernelText = this.systemKernel?.(provider) || '';
    const system = [
      ...(allowTools ? inspectPrompt : readOnlyPrompt)(this.replyLanguage()),
      ...(kernelText ? ['', kernelText] : []),
      ...(progress ? ['', '主任务当前这一轮还在进行，已经完成的进度如下：', progress] : []),
      ...(sideHistory ? ['', '同一旁路面板里前序的问答记录（供连续追问参考）：', sideHistory] : []),
    ].join('\n');
    if (provider === 'codex') return this.askCodex(conv, entry, { question, cwd, model, effort, codex, codexHome, getHistory, system, allowTools });
    if (provider === 'gemini') return this.askGemini(conv, entry, { question, cwd, model, effort, gemini, geminiDir, getHistory, system, allowTools });

    // A session that goes on keeps the system prompt it began with and ignores a new one (live-rules.js),
    // the main task's: there, all a side question must know goes with the question.
    const goesOn = Boolean(resume?.sessionId);
    const history = goesOn ? '' : getHistory();
    const args = [
      ...this.cfg.claudePrefixArgs,
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--no-session-persistence',
      ...(allowTools
        ? ['--permission-mode', 'manual', '--permission-prompt-tool', 'stdio', '--tools', 'Read,Grep,Glob,Bash', '--disallowedTools', 'Write,Edit,MultiEdit,NotebookEdit']
        : ['--permission-mode', 'dontAsk', '--tools', 'Read,Grep,Glob']),
      '--strict-mcp-config',
      ...(goesOn ? [] : ['--append-system-prompt', system]),
    ];
    if (goesOn) {
      args.push('--resume', resume.sessionId, '--fork-session');
      if (resume.at) args.push('--resume-session-at', resume.at);
    }
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    let child;
    try {
      child = this.spawnImpl(this.cfg.claudeBin, args, { cwd, env: claudeEnv(claudeDir), stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      this.end(conv, entry, 'error', `无法启动 Claude：${err.message}`);
      return entry;
    }
    const slot = { child, entry, conv, convId: conv.id };
    this.active.set(entry.id, slot);
    let buf = '';
    let streamed = '';
    let stderr = '';
    let lastPush = 0;
    const pushLazy = () => { if (Date.now() - lastPush > 250) { lastPush = Date.now(); this.onUpdate?.(conv, entry, false); } };
    const timer = setTimeout(() => {
      this.end(conv, entry, 'error', '旁路提问超时（3 分钟）');
      child.kill('SIGTERM');
    }, TIMEOUT_MS);
    slot.timer = timer;
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-2000); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.type === 'stream_event' && m.event?.type === 'content_block_delta' && m.event.delta?.type === 'text_delta') {
          streamed += m.event.delta.text || '';
          entry.answer = streamed.slice(0, MAX_ANSWER);
          pushLazy();
        } else if (m.type === 'stream_event' && m.event?.type === 'message_start' && streamed && !streamed.endsWith('\n')) {
          streamed += '\n\n';
        } else if (m.type === 'assistant' && Array.isArray(m.message?.content)) {
          for (const b of m.message.content) {
            if (b.type === 'tool_use') {
              upsertSideTool(entry, b.id, b.name, summarizeTool(b.name, b.input || {}), 'running');
              pushLazy();
            }
          }
        } else if (m.type === 'user' && Array.isArray(m.message?.content)) {
          for (const b of m.message.content) {
            if (b.type === 'tool_result' && b.tool_use_id) {
              upsertSideTool(entry, b.tool_use_id, '', '', b.is_error ? 'error' : 'done');
              pushLazy();
            }
          }
        } else if (m.type === 'control_request') {
          const req = m.request || {};
          const tool = req.tool_name || '';
          const ok = allowTools && (
            ['Read', 'Grep', 'Glob'].includes(tool)
            || (tool === 'Bash' && isSafeInspectionCommand(req.input?.command))
          );
          const response = ok
            ? { behavior: 'allow', updatedInput: req.input }
            : { behavior: 'deny', message: allowTools ? '旁路提问仅允许运行只读检查命令，禁止修改文件或状态。' : '旁路提问当前处于只读查文件模式。' };
          child.stdin.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } })}\n`);
        } else if (m.type === 'result') {
          if (typeof m.total_cost_usd === 'number') entry.costUsd = m.total_cost_usd;
          if (m.is_error || m.subtype !== 'success') this.end(conv, entry, 'error', String(m.result || `Claude 返回错误（${m.subtype}）`).slice(0, 300));
          else {
            if (typeof m.result === 'string' && m.result.trim() && !streamed.trim()) entry.answer = m.result.slice(0, MAX_ANSWER);
            this.end(conv, entry, 'done');
          }
          child.stdin.end();
        }
      }
    });
    child.on('error', (err) => this.end(conv, entry, 'error', `无法启动 Claude：${err.message}`));
    child.on('close', (code, signal) => {
      if (entry.status === 'running') {
        this.log.warn(`旁路提问失败 conv=${conv.id} code=${code} signal=${signal}: ${stderr.trim().slice(-300)}`);
        this.end(conv, entry, 'error', `Claude 进程意外退出（${signal || `代码 ${code}`}）`);
      }
      clearTimeout(timer);
      this.active.delete(entry.id);
    });
    const fullQuestion = goesOn ? `${system}\n\n问题：${question}`
      : history ? `以下是当前对话的可见历史：\n${history}\n\n问题：${question}` : question;
    child.stdin.write(`${JSON.stringify({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: fullQuestion }, parent_tool_use_id: null, session_id: 'default' })}\n`);
    this.log.info(`旁路提问开始 conv=${conv.id} btw=${entry.id} pid=${child.pid ?? '-'} tools=${allowTools}`);
    return entry;
  }

  /** Codex side question: OS-enforced `read-only` sandbox allows safe inspection commands without writes. */
  askCodex(conv, entry, { question, cwd, model, effort, codex, codexHome, getHistory, system }) {
    let streamed = '';
    let lastPush = 0;
    const client = new CodexClient(this.cfg, { cwd, codexHome, onNotification: (method, p) => {
      if (entry.status !== 'running') return;
      if (method === 'item/agentMessage/delta') {
        streamed += p.delta;
        entry.answer = streamed.slice(0, MAX_ANSWER);
        if (Date.now() - lastPush > 250) { lastPush = Date.now(); this.onUpdate?.(conv, entry, false); }
      } else if ((method === 'item/started' || method === 'item/completed') && p.item?.type === 'commandExecution') {
        upsertSideTool(entry, p.item.id, 'Bash', p.item.command || '命令检查', method === 'item/completed' ? (p.item.status === 'failed' ? 'error' : 'done') : 'running');
        this.onUpdate?.(conv, entry, false);
      }
    } });
    const slot = { child: client.child, entry, conv, convId: conv.id, client, codexHome };
    this.active.set(entry.id, slot);
    slot.timer = setTimeout(() => { this.end(conv, entry, 'error', '旁路提问超时（3 分钟）'); client.close(); }, TIMEOUT_MS);
    const params = { model: model || null, cwd, approvalPolicy: 'never', sandbox: 'read-only', developerInstructions: system, ephemeral: true };
    (async () => {
      await client.open();
      let forked = false;
      // The main turn can advance during initialize. Without a turn id only the same tip is safe.
      if (codex?.threadId && (codex.lastTurnId || conv.tips?.[`codex:${codex.threadId}`] === codex.historyId)) {
        forked = await client.forkThread({ ...params, threadId: codex.threadId, ...(codex.lastTurnId ? { lastTurnId: codex.lastTurnId } : {}) })
          .then(() => true, () => false);
      }
      if (!forked) await client.startThread(params);
      if (!client.threadId || client.threadId === codex?.threadId) throw new Error('未能建立独立的提问线程');
      const history = forked ? '' : getHistory();
      const text = history ? `以下是当前对话的可见历史：\n${history}\n\n问题：${question}` : question;
      await client.turn([{ type: 'text', text }], effort ? { effort } : {});
      this.end(conv, entry, 'done');
    })().catch((err) => {
      if (entry.status === 'running') {
        this.log.warn(`旁路提问失败 conv=${conv.id}: ${err.message}`);
        this.end(conv, entry, 'error', `Codex 返回错误：${String(err.message).slice(0, 200)}`);
      }
    }).finally(() => {
      clearTimeout(slot.timer);
      this.active.delete(entry.id);
      client.close();
    });
    this.log.info(`旁路提问开始 conv=${conv.id} btw=${entry.id} provider=codex`);
    return entry;
  }

  /** Antigravity / Gemini CLI side question: forked session with read-only or allowlisted inspection commands. */
  askGemini(conv, entry, { question, cwd, model, effort, gemini, geminiDir, getHistory, system, allowTools }) {
    let streamed = '';
    let lastPush = 0;
    const client = new AcpClient(this.cfg, {
      cwd, geminiDir, servers: [], bypass: false,
      onUpdate: (u) => {
        if (entry.status !== 'running') return;
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
          streamed += u.content.text;
          entry.answer = streamed.slice(0, MAX_ANSWER);
          if (Date.now() - lastPush > 250) { lastPush = Date.now(); this.onUpdate?.(conv, entry, false); }
        } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
          const norm = normalizeAcpTool(u);
          const st = u.status === 'completed' ? 'done' : u.status === 'failed' ? 'error' : 'running';
          upsertSideTool(entry, u.toolCallId, norm.name, norm.summary, st);
          this.onUpdate?.(conv, entry, false);
        }
      },
      onRequest: (method, params) => {
        if (method !== 'session/request_permission' || !allowTools) return { outcome: { outcome: 'cancelled' } };
        const allowOpt = (params?.options || []).find((x) => x.kind === 'allow_once');
        const rejectOpt = (params?.options || []).find((x) => x.kind === 'reject_once');
        const call = params?.toolCall || {};
        const norm = normalizeAcpTool(call);
        const cmd = String(call.rawInput?.command || call.rawInput?.CommandLine || '');
        const ok = allowOpt && (
          ['Read', 'Grep'].includes(norm.name)
          || (norm.name === 'Bash' && isSafeInspectionCommand(cmd))
        );
        if (ok) return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
        return rejectOpt ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } } : { outcome: { outcome: 'cancelled' } };
      },
    });
    const slot = { child: client.child, entry, conv, convId: conv.id, client };
    this.active.set(entry.id, slot);
    slot.timer = setTimeout(() => { this.end(conv, entry, 'error', '旁路提问超时（3 分钟）'); client.close(); }, TIMEOUT_MS);
    (async () => {
      await client.initialize();
      const sameTip = gemini && conv.tips?.[`gemini:${gemini.sessionId}`] === gemini.historyId;
      const session = await client.open({ forkSessionId: sameTip ? gemini.sessionId : null, systemAppend: system });
      if (!session.sessionId || session.sessionId === gemini?.sessionId) throw new Error('未能建立独立的提问会话');
      slot.sessionId = session.sessionId;
      if (!allowTools && (session.modes?.availableModes || []).some((m) => m.id === 'plan')) {
        await client.request('session/set_mode', { sessionId: session.sessionId, modeId: 'plan' }).catch(() => {});
      }
      if (model) {
        const resolved = resolveGeminiSelection(null, session.models?.availableModels, model, effort);
        await client.request('session/set_model', { sessionId: session.sessionId, modelId: resolved.modelId });
      }
      const prefix = [];
      if (!client.systemAppended || client.forked) prefix.push(system); // a fork keeps the main task's, as above
      const history = client.forked ? '' : getHistory();
      if (history) prefix.push(`以下是当前对话的可见历史：\n${history}`);
      const text = prefix.length ? `${prefix.join('\n\n')}\n\n问题：${question}` : question;
      await client.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text }] }, TIMEOUT_MS);
      this.end(conv, entry, 'done');
    })().catch((err) => {
      if (entry.status === 'running') {
        this.log.warn(`旁路提问失败 conv=${conv.id}: ${err.message}`);
        this.end(conv, entry, 'error', `Antigravity 返回错误：${String(err.message).slice(0, 200)}`);
      }
    }).finally(() => {
      clearTimeout(slot.timer);
      this.active.delete(entry.id);
      client.close();
    });
    this.log.info(`旁路提问开始 conv=${conv.id} btw=${entry.id} provider=gemini tools=${allowTools}`);
    return entry;
  }

  end(conv, entry, status, error) {
    if (entry.status !== 'running') return;
    entry.status = status;
    if (error) entry.error = error;
    for (const t of entry.tools || []) if (t.state === 'running') t.state = status === 'done' ? 'done' : 'stopped';
    entry.finishedAt = new Date().toISOString();
    const slot = this.active.get(entry.id);
    if (slot) clearTimeout(slot.timer);
    this.onUpdate?.(conv, entry, true);
  }

  /** Stops a running side question while keeping any partial answer streamed so far. */
  stop(id) {
    const slot = this.active.get(id);
    if (!slot) return false;
    this.end(slot.conv, slot.entry, 'stopped');
    if (slot.client) {
      if (slot.sessionId) slot.client.notify?.('session/cancel', { sessionId: slot.sessionId });
      slot.client.close();
    } else {
      slot.child.kill('SIGTERM');
    }
    this.active.delete(id);
    return true;
  }

  /** Cancels and discards a side question (deleted, or its chat deleted). */
  cancel(id) {
    const slot = this.active.get(id);
    if (!slot) return false;
    if (slot.entry.status === 'running') {
      slot.entry.status = 'error';
      slot.entry.error = '已取消';
    }
    if (slot.client) slot.client.close(); else slot.child.kill('SIGTERM');
    clearTimeout(slot.timer);
    this.active.delete(id);
    return true;
  }

  shutdown() {
    for (const id of [...this.active.keys()]) this.cancel(id);
  }
}
