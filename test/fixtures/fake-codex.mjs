import http from 'node:http';
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve as fullPath } from 'node:path';
import { START_MS, change, pathOf, readText, sleep, stepsIn, unifiedDiff } from './fake-files.mjs';
import { isMcpPrompt, mcpPrompt } from './fake-mcp-call.mjs';
import { fakeTitle, isTitlePrompt } from './fake-title.mjs';

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
function fakeAuthRecord({ email, plan = 'team', accountId = '', workspaceName = '' }) {
  const idToken = `${b64url({ alg: 'none' })}.${b64url({ email, 'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: plan } })}.sig`;
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    workspace_name: workspaceName,
    tokens: { id_token: idToken, access_token: idToken, refresh_token: `rt-${Date.now()}-${Math.random()}`, account_id: accountId },
  };
}

// Simulated `codex login` loopback OAuth server for multi-workspace sign-in tests.
if (process.argv.includes('login')) {
  const home = process.env.CODEX_HOME || '/tmp';
  const expectedState = process.env.FAKE_CODEX_LOGIN_STATE || `st-${process.pid}-${Date.now()}`;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    // Codex 0.179 writes auth.json, redirects, then waits for the success page before exiting.
    if (req.url === '/success' && existsSync(join(home, 'auth.json'))) {
      res.writeHead(200); res.end('ok');
      server.close(() => process.exit(0));
      return;
    }
    if (u.pathname !== '/auth/callback') { res.writeHead(404); res.end('not found'); return; }
    const code = u.searchParams.get('code') || '';
    const state = u.searchParams.get('state') || '';
    if (!code || code === 'bad' || state !== expectedState) {
      res.writeHead(400); res.end('invalid callback');
      server.close(() => process.exit(1));
      return;
    }
    const rec = fakeAuthRecord({
      email: process.env.FAKE_CODEX_LOGIN_EMAIL || 'team@example.test',
      plan: process.env.FAKE_CODEX_LOGIN_PLAN || 'team',
      accountId: process.env.FAKE_CODEX_LOGIN_ACCOUNT_ID || 'acct-new',
      workspaceName: process.env.FAKE_CODEX_LOGIN_WORKSPACE || 'TeamNew',
    });
    writeFileSync(join(home, 'auth.json'), JSON.stringify(rec));
    if (code.startsWith('redirect-')) {
      const location = `http://127.0.0.1:${server.address().port}/success?example=ignored`;
      res.writeHead(302, { Location: location }); res.end();
      return;
    }
    res.writeHead(200); res.end('ok');
    process.stdout.write('Successfully logged in\n');
    server.close(() => process.exit(0));
  });
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    const redirect = encodeURIComponent(`http://127.0.0.1:${port}/auth/callback`);
    const url = `https://auth.openai.com/oauth/authorize?response_type=code&client_id=test&redirect_uri=${redirect}&state=${expectedState}&scope=openid+profile+email`;
    process.stdout.write(`Starting local login server on http://127.0.0.1:${port}.\n`);
    if (process.env.FAKE_CODEX_SPLIT_URL === '1') {
      const mid = Math.floor(url.length / 2);
      process.stdout.write(url.slice(0, mid));
      setTimeout(() => process.stdout.write(`${url.slice(mid)}\n`), 60);
    } else {
      process.stdout.write(`\n${url}\n\n`);
    }
  });
  process.on('SIGTERM', () => server.close(() => process.exit(1)));
  await new Promise(() => {});
}

// `codex debug models`: the catalogue, where each model's context sizes are.
if (process.argv.includes('debug') && process.argv.includes('models')) {
  process.stdout.write(JSON.stringify({ models: [
    { slug: 'codex-test', context_window: 110000, max_context_window: 400000, effective_context_window_percent: 100 },
  ] }));
  process.exit(0);
}

let modelContextWindow = 110000; // or the thread's `config.model_context_window`
let opened = {}; // what the thread was started, resumed or forked with

function readLocalAuth() {
  const home = process.env.CODEX_HOME || '/tmp';
  if (existsSync(join(home, 'fake-codex-fail-auth'))) return null;
  const p = join(home, 'auth.json');
  if (!existsSync(p)) return { email: 'codex@example.test', plan: 'plus', accountId: '', workspaceName: '' };
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    const toks = raw.tokens || {};
    let claims = {};
    if (typeof toks.id_token === 'string' && toks.id_token.split('.').length === 3) {
      claims = JSON.parse(Buffer.from(toks.id_token.split('.')[1], 'base64url').toString('utf8'));
    }
    const auth = claims['https://api.openai.com/auth'] || {};
    const wsMarker = join(home, 'fake-codex-workspace-name');
    const wsFromFile = existsSync(wsMarker) ? readFileSync(wsMarker, 'utf8').trim() : '';
    return {
      email: claims.email || raw.email || 'codex@example.test',
      plan: auth.chatgpt_plan_type || raw.plan || 'plus',
      accountId: toks.account_id || auth.chatgpt_account_id || raw.account_id || '',
      workspaceName: raw.workspace_name || raw.workspaceName || wsFromFile,
    };
  } catch {
    return { email: 'codex@example.test', plan: 'plus', accountId: '', workspaceName: '' };
  }
}

// MCP servers given as `-c mcp_servers.<name>={ … }` (a remote run's), header values in env vars.
const mcpServers = {};
process.argv.forEach((a, i) => {
  const m = process.argv[i - 1] === '-c' && a.match(/^mcp_servers\.([\w-]+)=(.*)$/s);
  if (!m) return;
  const s = JSON.parse(m[2].replace(/" = /g, '": '));
  mcpServers[m[1]] = { url: s.url, headers: Object.fromEntries(Object.entries(s.env_http_headers || {}).map(([k, v]) => [k, process.env[v]])) };
});

// This server's own replies get the whole table at once.
const table = process.argv.map(a => a.match(/^mcp_servers=(.*)$/s)?.[1]).find(Boolean);
for (const [name, s] of Object.entries(table ? JSON.parse(table.replace(/" = /g, '": ')) : {})) {
  if (s.url) mcpServers[name] = { url: s.url, headers: Object.fromEntries(Object.entries(s.env_http_headers || {}).map(([k, v]) => [k, process.env[v]])) };
}

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const reply = (id, result) => send({ id, result });
const notify = (method, params) => send({ method, params });
const approvals = new Map();
// Threads outlive the process, as Codex keeps them in CODEX_HOME: id -> list of turn ids.
const store = join(process.env.CODEX_HOME || '/tmp', 'fake-codex-threads.json');
const threads = existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : {};
const save = () => writeFileSync(store, JSON.stringify(threads));
const enableSteer = process.argv.includes('--enable-steer');
const demoInvoices = () => process.argv.includes('--demo-invoices') &&
  process.argv.some(a => a.startsWith('mcp_servers=') && a.includes('"invoices"') && a.includes('"demo-invoices"'));
let threadId = null;
let threadServiceTier = null;
let lastTurnServiceTier = null;
let serial = 0, active, timer;
let steeredTexts = [];
const newThread = (turns = []) => { threadId = `thread-${Object.keys(threads).length + 1}`; threads[threadId] = turns; save(); return { thread: { id: threadId } }; };
const models = [{ id: 'codex-test', model: 'codex-test', displayName: 'Codex Test', isDefault: true,
  supportedReasoningEfforts: ['low', 'high', 'ultra'].map(reasoningEffort => ({ reasoningEffort })),
  serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' }] }];
function finish(text, status = 'completed', error = null) {
  if (!active) return;
  if (text) {
    notify('item/agentMessage/delta', { threadId, turnId: active, itemId: `msg-${active}`, delta: text });
    notify('item/completed', { threadId, turnId: active, item: { id: `msg-${active}`, type: 'agentMessage', text, phase: 'final_answer' } });
  }
  const n = threads[threadId].length;
  notify('thread/tokenUsage/updated', { threadId, tokenUsage: { total: { inputTokens: 400 * n, cachedInputTokens: 100 * n, outputTokens: 5 * n, totalTokens: 405 * n },
    last: { inputTokens: 400, cachedInputTokens: 100, outputTokens: 5, totalTokens: 405 }, modelContextWindow } });
  notify('turn/completed', { threadId, turn: { id: active, status, error } }); active = null;
}
const answers = new Map();
/** File work as Codex reports it: the item starts, the patch goes in without waiting, the item ends. */
async function fileStep(step, i) {
  if (step.wait) return sleep(step.wait);
  const at = { threadId, turnId: active };
  if (step.run) {
    const item = { id: `cmd-${active}-${i}`, type: 'commandExecution', command: `/bin/bash -lc '${step.run}'`, cwd: process.cwd(), status: 'inProgress',
      commandActions: [step.does ? { type: 'unknown', command: step.run } : { type: 'read', command: step.run, name: 'x', path: 'x' }] };
    if (step.late) change(step);
    notify('item/started', { ...at, item, startedAtMs: Date.now() });
    await sleep(START_MS);
    if (!step.late) change(step);
    return notify('item/completed', { ...at, item: { ...item, status: 'completed', exitCode: 0 }, completedAtMs: Date.now() });
  }
  const path = fullPath(pathOf(step));
  const before = readText(path);
  const after = step.write ?? null ? step.text : step.edit ? before.replace(step.from, () => step.to) : null;
  const made = step.move ? { path, kind: { type: 'update', move_path: fullPath(step.to) }, diff: `@@ -1 +1 @@\n ${before.split('\n')[0]}\n\n\nMoved to: ${fullPath(step.to)}` }
    : before === null ? { path, kind: { type: 'add' }, diff: after } : after === null ? { path, kind: { type: 'delete' }, diff: before }
      : { path, kind: { type: 'update', move_path: null }, diff: unifiedDiff(before, after) };
  const item = { id: `patch-${active}-${i}`, type: 'fileChange', changes: [made], status: 'inProgress' };
  if (step.late) change(step);
  notify('item/started', { ...at, item, startedAtMs: Date.now() });
  if (step.ask) {
    const id = 8000 + i;
    const allowed = await new Promise((done) => {
      answers.set(id, done);
      send({ id, method: 'item/fileChange/requestApproval', params: { ...at, itemId: item.id, startedAtMs: Date.now() } });
    });
    if (allowed.decision !== 'accept') return notify('item/completed', { ...at, item: { ...item, status: 'declined' }, completedAtMs: Date.now() });
  } else if (!step.late) await sleep(START_MS);
  if (!step.late) change(step);
  return notify('item/completed', { ...at, item: { ...item, status: 'completed' }, completedAtMs: Date.now() });
}
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const message = JSON.parse(line);
  if (!message.method) {
    if (answers.has(message.id)) { answers.get(message.id)(message.result); answers.delete(message.id); return; }
    const waiting = approvals.get(message.id); if (!waiting) return;
    approvals.delete(message.id);
    if (waiting === 'agents') {
      notify('item/completed', { threadId: 'B', turnId: 't-B', item: { id: 'b', type: 'agentMessage', text: '[文档乙](b.md)' } });
      notify('turn/completed', { threadId: 'B', turn: { id: 't-B', status: message.result?.decision === 'accept' ? 'completed' : 'failed' } });
      notify('item/completed', { threadId, turnId: active, item: { id: `msg-${active}`, type: 'agentMessage', text: '[总结](sum.md)' } });
      return finish('');
    }
    if (waiting === 'question') return finish(Object.keys(message.result.answers).length ? 'ANSWERED' : 'UNANSWERED');
    const allow = waiting === 'form' ? message.result?.action === 'accept' : waiting === 'mcp' ? Object.values(message.result.answers)[0]?.answers[0] === 'Accept' : message.result?.decision === 'accept';
    return finish(allow ? 'ALLOWED' : 'DENIED');
  }
  if (/^thread\/(start|resume|fork)$/.test(message.method)) {
    opened = message.params;
    modelContextWindow = message.params.config?.model_context_window || 110000;
  }
  switch (message.method) {
    case 'initialize': return reply(message.id, { userAgent: 'codex/0.169.0' });
    case 'initialized': return;
    case 'account/read': {
      const local = process.argv.includes('--logged-out') ? null : readLocalAuth();
      if (!local) return reply(message.id, { account: null, requiresOpenaiAuth: true });
      return reply(message.id, {
        account: { type: 'chatgpt', email: local.email, planType: local.plan, ...(local.workspaceName ? { workspaceName: local.workspaceName } : {}) },
        requiresOpenaiAuth: true,
        ...(local.accountId ? { workspaceRouting: { chatgptAccountId: local.accountId, backendOrigin: 'https://chatgpt.com', accountRoutingOverride: 'NO_CONSTRAINT' } } : {}),
      });
    }
    case 'account/rateLimits/read': {
      if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, 'rateLimits\n');
      const resets = join(process.env.CODEX_HOME || '/tmp', 'fake-reset.json');
      if (existsSync(resets)) return reply(message.id, JSON.parse(readFileSync(resets, 'utf8')));
      // fake-codex-usage.json in CODEX_HOME: the primary limit to report (quota warnings).
      const usageFile = join(process.env.CODEX_HOME || '/tmp', 'fake-codex-usage.json');
      const primary = existsSync(usageFile) ? JSON.parse(readFileSync(usageFile, 'utf8')) : { usedPercent: 12, resetsAt: 1900000000 };
      const local = readLocalAuth();
      return reply(message.id, { rateLimits: { primary, credits: { hasCredits: false } }, ...(local?.accountId ? { accountId: local.accountId } : {}) });
    }
    case 'account/rateLimitResetCredit/consume': {
      const resets = join(process.env.CODEX_HOME || '/tmp', 'fake-reset.json');
      if (!existsSync(resets)) return reply(message.id, { outcome: 'noCredit' });
      const state = JSON.parse(readFileSync(resets, 'utf8'));
      if (state.rateLimitResetCredits?.credits?.[0]?.id !== message.params.creditId) return reply(message.id, { outcome: 'noCredit' });
      state.rateLimitResetCredits = { availableCount: 0, credits: null };
      state.rateLimits = { primary: { usedPercent: 0 } };
      writeFileSync(resets, JSON.stringify(state));
      return reply(message.id, { outcome: 'reset' });
    }
    case 'model/list': return reply(message.id, { data: models, nextCursor: null });
    case 'config/read': return reply(message.id, { config: { mcp_servers: demoInvoices() ? { invoices: { enabled: true } } : {} } });
    case 'mcpServerStatus/list': return reply(message.id, { data: demoInvoices() ? [{ name: 'invoices', tools: { tabulate: {} } }] : [] });
    case 'skills/list': return reply(message.id, { data: [{ cwd: '/tmp', skills: [
      { name: 'code-review', description: '代码审查与重构检查', enabled: true },
      { name: 'release-notes', description: '发布日志与变更整理', enabled: true },
    ] }] });
    case 'collaborationMode/list': return reply(message.id, { data: [{ name: 'Default', mode: 'default' }, { name: 'Plan', mode: 'plan' }] });
    case 'thread/start':
      threadServiceTier = message.params.serviceTier ?? null;
      return reply(message.id, { ...newThread(), model: message.params.model, serviceTier: threadServiceTier || 'default' });
    case 'thread/resume': {
      if (!threads[message.params.threadId]) return send({ id: message.id, error: { code: -32600, message: 'no rollout found' } });
      threadId = message.params.threadId;
      if ('serviceTier' in message.params) threadServiceTier = message.params.serviceTier ?? null;
      notify('thread/tokenUsage/updated', { threadId, tokenUsage: { total: { inputTokens: 400 * threads[threadId].length, cachedInputTokens: 100 * threads[threadId].length, outputTokens: 5 * threads[threadId].length, totalTokens: 0 }, modelContextWindow } });
      return reply(message.id, { thread: { id: threadId }, model: message.params.model, serviceTier: threadServiceTier || 'default' });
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
      steeredTexts = [];
      lastTurnServiceTier = 'serviceTier' in message.params ? (message.params.serviceTier ?? null) : threadServiceTier;
      const before = threads[threadId].length;
      threads[threadId].push(active); save();
      reply(message.id, { turn: { id: active, status: 'inProgress' } });
      notify('turn/started', { threadId, turn: { id: active, status: 'inProgress' } });
      // fake-codex-updated.json in CODEX_HOME: what each turn says of the plan's windows.
      const told = join(process.env.CODEX_HOME || '/tmp', 'fake-codex-updated.json');
      if (existsSync(told)) notify('account/rateLimits/updated', { rateLimits: JSON.parse(readFileSync(told, 'utf8')) });
      const text = message.params.input.filter(p => p.type === 'text').at(-1)?.text || '';
      if (text.includes('MAMBABOT_READY')) return finish('MAMBABOT_READY');
      if (process.argv.includes('--demo-invoices') && text === '把本周发票整理成表格' && !demoInvoices()) {
        notify('item/completed', { threadId, turnId: active, item: { type: 'mcpToolCall', server: 'invoices',
          tool: 'tabulate', id: 'invoices-1', status: 'failed', error: { code: 'MCP_SERVER_NOT_FOUND' } } });
        return finish('发票工具不可用，尚未生成表格。');
      }
      const steps = stepsIn(text);
      if (steps) {
        (async () => { for (const [i, step] of steps.entries()) await fileStep(step, i); finish('files done'); })();
        return;
      }
      if (text === 'two agents') {
        // Two sub-agents write at the same time as the reply, as Codex 0.179 reports them.
        const main = { threadId, turnId: active, itemId: `msg-${active}` };
        const say = (id, itemId, delta) => notify('item/agentMessage/delta', { threadId: id, turnId: `t-${id}`, itemId, delta });
        notify('item/started', { threadId, turnId: active, item: { id: 'spawn-a', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'inProgress', senderThreadId: threadId, receiverThreadIds: ['A'], prompt: '整理文档甲', agentsStates: {} } });
        for (const id of ['A', 'B']) {
          notify('thread/started', { thread: { id, parentThreadId: threadId, agentNickname: `agent-${id}`, agentRole: null } });
          notify('turn/started', { threadId: id, turn: { id: `t-${id}`, status: 'inProgress' } });
        }
        notify('item/agentMessage/delta', { ...main, delta: '[总' });
        say('A', 'a', '[文档甲]('); say('B', 'b', '[文档乙](');
        notify('item/started', { threadId: 'A', turnId: 't-A', item: { id: 'cmd-a', type: 'commandExecution', command: 'echo a', status: 'inProgress' } });
        notify('item/agentMessage/delta', { ...main, delta: '结](sum.md)' });
        say('A', 'a', 'a.md)'); say('B', 'b', 'b.md)');
        notify('item/completed', { threadId: 'A', turnId: 't-A', item: { id: 'cmd-a', type: 'commandExecution', command: 'echo a', status: 'completed', aggregatedOutput: 'a' } });
        notify('item/completed', { threadId: 'A', turnId: 't-A', item: { id: 'a', type: 'agentMessage', text: '[文档甲](a.md)' } });
        notify('thread/tokenUsage/updated', { threadId: 'A', tokenUsage: { last: { inputTokens: 9, cachedInputTokens: 0, outputTokens: 1, totalTokens: 10 }, modelContextWindow: 5 } });
        notify('turn/completed', { threadId: 'A', turn: { id: 't-A', status: 'completed' } });
        const id = 9000 + serial;
        approvals.set(id, 'agents');
        send({ id, method: 'item/commandExecution/requestApproval', params: { threadId: 'B', turnId: 't-B', itemId: 'cmd-b', command: 'echo b', cwd: '/tmp' } });
        return;
      }
      if (isTitlePrompt(text)) {
        fakeTitle(text, { by: 'codex', args: process.argv.slice(2), thread: opened, effort: message.params.effort || null }).then((answer) => {
          if (answer.tool) notify('item/started', { threadId, turnId: active, item: { id: `tool-${active}`, type: 'commandExecution', command: 'ls', cwd: '/tmp', status: 'inProgress' } });
          else if (answer.error) finish('', 'failed', { message: answer.error });
          else if (answer.text) finish(answer.text);
        });
        return;
      }
      if (text === 'handoff?') return finish(`system=${opened.developerInstructions}`);
      if (text === 'tier?') return finish(`TIER:${threadServiceTier ?? 'standard'}/${lastTurnServiceTier ?? 'standard'}`);
      if (text === 'steer-slow') {
        notify('item/started', { threadId, turnId: active, item: { id: `tool-${active}`, type: 'commandExecution', command: 'echo working', cwd: '/tmp', status: 'inProgress' } });
        timer = setTimeout(() => {
          notify('item/completed', { threadId, turnId: active, item: { id: `tool-${active}`, type: 'commandExecution', command: 'echo working', cwd: '/tmp', status: 'completed' } });
          finish(`STEERED:${steeredTexts.join('|') || 'none'}`);
        }, 1200);
        return;
      }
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
      if (text.includes('codex-limit')) {
        if (text.includes('opaque-action')) notify('item/completed', {
          threadId, turnId: active, item: { type: 'unknownAction', id: 'external', status: 'completed' },
        });
        const marker = join(process.env.CODEX_HOME || '/tmp', 'fake-codex-limit');
        if (!existsSync(join(process.env.CODEX_HOME || '/tmp', 'fake-codex-no-limit')) || existsSync(marker)) {
          return finish('', 'failed', { message: "You've hit your usage limit. Upgrade to Pro or try again in 3 days." });
        }
        return finish(`CODEX_OK:${readLocalAuth()?.workspaceName || 'primary'}`);
      }
      if (isMcpPrompt(text)) { mcpPrompt(text, mcpServers).then(t => finish(t)); return; }
      if (['permission', 'deny', 'mcp permission', 'mcp form', 'mcp form deny', 'mcp form safe', 'question'].includes(text)) {
        const id = 7000 + serial;
        const item = { id: `tool-${active}`, type: 'commandExecution', command: 'printf safe-test', cwd: '/tmp', status: 'inProgress' };
        notify('item/started', { threadId, turnId: active, item });
        if (text.startsWith('mcp form')) {
          approvals.set(id, 'form');
          return send({ id, method: 'mcpServer/elicitation/request', params: { threadId, turnId: active, serverName: 'assistant-tasks', mode: 'form',
            _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: text === 'mcp form safe' ? 'get_failover_chain' : 'list_scheduled_tasks', tool_params: {} },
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
    case 'turn/steer': {
      if (!enableSteer) return send({ id: message.id, error: { code: -32601, message: 'Unsupported fixture request' } });
      if (!active || (message.params.expectedTurnId && message.params.expectedTurnId !== active)) {
        return send({ id: message.id, error: { code: -32602, message: 'No active turn to steer' } });
      }
      const steered = (message.params.input || []).filter(p => p.type === 'text').map(p => p.text).join(' ');
      steeredTexts.push(steered);
      const cid = message.params.clientUserMessageId || null;
      reply(message.id, { turnId: active });
      const item = { id: `um-${++serial}`, type: 'userMessage', content: message.params.input || [], ...(cid ? { clientId: cid } : {}) };
      clearTimeout(timer);
      timer = setTimeout(() => {
        notify('item/started', { threadId, turnId: active, item });
        notify('item/completed', { threadId, turnId: active, item });
        notify('item/completed', { threadId, turnId: active, item: { id: `tool-${active}`, type: 'commandExecution', command: 'echo working', cwd: '/tmp', status: 'completed' } });
        finish(`STEERED:${steeredTexts.join('|')}`);
      }, Number(process.env.FAKE_STEER_DELAY_MS || 90));
      return;
    }
    case 'turn/interrupt': clearTimeout(timer); reply(message.id, {}); return finish('', 'interrupted');
    default: return send({ id: message.id, error: { code: -32601, message: 'Unsupported fixture request' } });
  }
});
input.on('close', () => { clearTimeout(timer); process.exit(0); });
