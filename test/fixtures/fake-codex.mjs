import { createInterface } from 'node:readline';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMcpPrompt, mcpPrompt } from './fake-mcp-call.mjs';

// MCP servers given as `-c mcp_servers.<name>={ … }` (a remote run's), header values in env vars.
const mcpServers = {};
process.argv.forEach((a, i) => {
  const m = process.argv[i - 1] === '-c' && a.match(/^mcp_servers\.([\w-]+)=(.*)$/s);
  if (!m) return;
  const s = JSON.parse(m[2].replace(/" = /g, '": '));
  mcpServers[m[1]] = { url: s.url, headers: Object.fromEntries(Object.entries(s.env_http_headers || {}).map(([k, v]) => [k, process.env[v]])) };
});

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const reply = (id, result) => send({ id, result });
const notify = (method, params) => send({ method, params });
const approvals = new Map();
// Threads outlive the process, as Codex keeps them in CODEX_HOME: id -> list of turn ids.
const store = join(process.env.CODEX_HOME || '/tmp', 'fake-codex-threads.json');
const threads = existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : {};
const save = () => writeFileSync(store, JSON.stringify(threads));
let threadId = null;
let serial = 0, active, timer;
const newThread = (turns = []) => { threadId = `thread-${Object.keys(threads).length + 1}`; threads[threadId] = turns; save(); return { thread: { id: threadId } }; };
const models = [{ id: 'codex-test', model: 'codex-test', displayName: 'Codex Test', isDefault: true,
  supportedReasoningEfforts: ['low', 'high', 'ultra'].map(reasoningEffort => ({ reasoningEffort })) }];
function finish(text, status = 'completed', error = null) {
  if (!active) return;
  if (text) {
    notify('item/agentMessage/delta', { threadId, turnId: active, itemId: `msg-${active}`, delta: text });
    notify('item/completed', { threadId, turnId: active, item: { id: `msg-${active}`, type: 'agentMessage', text, phase: 'final_answer' } });
  }
  const n = threads[threadId].length;
  notify('thread/tokenUsage/updated', { threadId, tokenUsage: { total: { inputTokens: 400 * n, cachedInputTokens: 100 * n, outputTokens: 5 * n, totalTokens: 405 * n },
    last: { inputTokens: 400, cachedInputTokens: 100, outputTokens: 5, totalTokens: 405 }, modelContextWindow: 110000 } });
  notify('turn/completed', { threadId, turn: { id: active, status, error } }); active = null;
}
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const message = JSON.parse(line);
  if (!message.method) {
    const waiting = approvals.get(message.id); if (!waiting) return;
    approvals.delete(message.id);
    if (waiting === 'question') return finish(Object.keys(message.result.answers).length ? 'ANSWERED' : 'UNANSWERED');
    const allow = waiting === 'form' ? message.result?.action === 'accept' : waiting === 'mcp' ? Object.values(message.result.answers)[0]?.answers[0] === 'Accept' : message.result?.decision === 'accept';
    return finish(allow ? 'ALLOWED' : 'DENIED');
  }
  switch (message.method) {
    case 'initialize': return reply(message.id, { userAgent: 'codex/0.169.0' });
    case 'initialized': return;
    case 'account/read': return reply(message.id, { account: process.argv.includes('--logged-out') ? null : { type: 'chatgpt', email: 'codex@example.test', planType: 'plus' }, requiresOpenaiAuth: true });
    case 'account/rateLimits/read': {
      // fake-codex-usage.json in CODEX_HOME: the primary limit to report (quota warnings).
      const usageFile = join(process.env.CODEX_HOME || '/tmp', 'fake-codex-usage.json');
      const primary = existsSync(usageFile) ? JSON.parse(readFileSync(usageFile, 'utf8')) : { usedPercent: 12, resetsAt: 1900000000 };
      return reply(message.id, { rateLimits: { primary, credits: { hasCredits: false } } });
    }
    case 'model/list': return reply(message.id, { data: models, nextCursor: null });
    case 'thread/start': return reply(message.id, { ...newThread(), model: message.params.model });
    case 'thread/resume': {
      if (!threads[message.params.threadId]) return send({ id: message.id, error: { code: -32600, message: 'no rollout found' } });
      threadId = message.params.threadId;
      notify('thread/tokenUsage/updated', { threadId, tokenUsage: { total: { inputTokens: 400 * threads[threadId].length, cachedInputTokens: 100 * threads[threadId].length, outputTokens: 5 * threads[threadId].length, totalTokens: 0 }, modelContextWindow: 110000 } });
      return reply(message.id, { thread: { id: threadId }, model: message.params.model });
    }
    case 'thread/fork': {
      const turns = threads[message.params.threadId];
      if (!turns) return send({ id: message.id, error: { code: -32600, message: 'no rollout found' } });
      const upto = message.params.lastTurnId ? turns.indexOf(message.params.lastTurnId) + 1 : turns.length;
      const forked = newThread(turns.slice(0, upto));
      return reply(message.id, { ...forked, model: message.params.model });
    }
    case 'thread/compact/start': {
      active = `turn-${process.pid}-${++serial}`;
      threads[threadId].push(active); save();
      reply(message.id, {});
      notify('turn/started', { threadId, turn: { id: active, status: 'inProgress' } });
      notify('item/started', { threadId, turnId: active, item: { id: `compact-${active}`, type: 'contextCompaction' } });
      notify('item/completed', { threadId, turnId: active, item: { id: `compact-${active}`, type: 'contextCompaction' } });
      return finish('');
    }
    case 'turn/start': {
      active = `turn-${process.pid}-${++serial}`;
      const before = threads[threadId].length;
      threads[threadId].push(active); save();
      reply(message.id, { turn: { id: active, status: 'inProgress' } });
      notify('turn/started', { threadId, turn: { id: active, status: 'inProgress' } });
      const text = message.params.input.filter(p => p.type === 'text').at(-1)?.text || '';
      if (text.includes('MAMBABOT_READY')) return finish('MAMBABOT_READY');
      if (text === 'history') return finish(`THREAD:${threadId} TURNS:${before} FIRST:${message.params.input[0].text}`);
      if (text === 'capture input') return finish(JSON.stringify(message.params.input));
      if (message.params.input.length === 1 && text.startsWith('btw ')) return finish(`SIDE:${threadId}:${before}`);
      if (text === 'slow') { timer = setTimeout(() => finish('SLOW'), 180); return; }
      if (text === 'count') {
        let all = '';
        let n = 0;
        timer = setInterval(() => {
          const delta = `第${++n}行\n`;
          all += delta;
          notify('item/agentMessage/delta', { threadId, turnId: active, itemId: `msg-${active}`, delta });
          if (n < 60) return;
          clearInterval(timer);
          notify('item/completed', { threadId, turnId: active, item: { id: `msg-${active}`, type: 'agentMessage', text: all } });
          finish('');
        }, 50);
        return;
      }
      if (text === 'expired') return finish('', 'failed', { message: '401 token expired, not logged in' });
      if (text.includes('show-history')) return finish(`FIRST:${message.params.input[0].text}`);
      if (text.includes('codex-limit')) return finish('', 'failed', { message: "You've hit your usage limit. Upgrade to Pro or try again in 3 days." });
      if (isMcpPrompt(text)) { mcpPrompt(text, mcpServers).then(t => finish(t)); return; }
      if (['permission', 'deny', 'mcp permission', 'mcp form', 'mcp form deny', 'question'].includes(text)) {
        const id = 7000 + serial;
        const item = { id: `tool-${active}`, type: 'commandExecution', command: 'printf safe-test', cwd: '/tmp', status: 'inProgress' };
        notify('item/started', { threadId, turnId: active, item });
        if (text.startsWith('mcp form')) {
          approvals.set(id, 'form');
          return send({ id, method: 'mcpServer/elicitation/request', params: { threadId, turnId: active, serverName: 'assistant-tasks', mode: 'form',
            _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'list_scheduled_tasks', tool_params: {} },
            message: 'Allow list_scheduled_tasks?', requestedSchema: { type: 'object', properties: {} } } });
        }
        if (text === 'mcp permission' || text === 'question') {
          approvals.set(id, text === 'question' ? 'question' : 'mcp');
          return send({ id, method: 'item/tool/requestUserInput', params: { threadId, turnId: active, itemId: item.id,
            questions: [{ id: 'mcp_choice', question: 'Allow this test operation?', options: (text === 'question' ? ['First', 'Second'] : ['Accept', 'Decline', 'Cancel']).map(label => ({ label, description: label })) }] } });
        }
        approvals.set(id, 'command');
        return send({ id, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: active, itemId: item.id, command: item.command, cwd: '/tmp' } });
      }
      return finish(`CODEX:${text}`);
    }
    case 'turn/interrupt': clearTimeout(timer); reply(message.id, {}); return finish('', 'interrupted');
    default: return send({ id: message.id, error: { code: -32601, message: 'Unsupported fixture request' } });
  }
});
input.on('close', () => { clearTimeout(timer); process.exit(0); });
