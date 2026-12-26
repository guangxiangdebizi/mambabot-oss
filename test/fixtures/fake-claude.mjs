// Stand-in for `claude -p --input-format stream-json --output-format stream-json`.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve as fullPath } from 'node:path';
import { START_MS, change, pathOf, sleep, stepsIn } from './fake-files.mjs';
import { isMcpPrompt, mcpPrompt } from './fake-mcp-call.mjs';
import { fakeTitle, isTitlePrompt } from './fake-title.mjs';
// Behaviour is chosen by the user prompt: slow | steps | background | tool | crash | args | echo | (default).
// A user message that arrives mid-turn is queued and taken in at the next step, as the CLI does.
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
/** FAKE_CLAUDE_LOG: a file with a line for every question put to the CLI ("get_usage <config dir>"). */
const tell = (what) => { if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, `${what} ${process.env.CLAUDE_CONFIG_DIR || '-'}\n`); };
const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();
/** FAKE_CLAUDE_USAGE: a JSON file with the limits to report; `null` in it is an endpoint that says no. */
const usageFile = () => (process.env.FAKE_CLAUDE_USAGE ? JSON.parse(readFileSync(process.env.FAKE_CLAUDE_USAGE, 'utf8')) : [
  { kind: 'session', group: 'session', percent: 9, severity: 'normal', resets_at: inHours(3) },
  { kind: 'weekly_all', group: 'weekly', percent: 11, severity: 'normal', resets_at: inHours(80) },
]);
// `claude auth status --json`; the end of the sign-in is what the file FAKE_CLAUDE_ENDS holds.
const ENDS = process.env.FAKE_CLAUDE_ENDS;
if (args[0] === 'auth' && args[1] === 'status') {
  tell('auth-status');
  process.stdout.write(JSON.stringify({ loggedIn: true, loginExpiresAt: ENDS && existsSync(ENDS) ? readFileSync(ENDS, 'utf8').trim() || null : null }, null, 2));
  process.exit(0);
}
// `claude auth login` without a terminal, word for word as 2.1.352 says it.
if (args[0] === 'auth' && args[1] === 'login') {
  tell(`auth-login ${args.slice(2).join(' ')}`);
  process.stdout.write('Opening browser to sign in…\nIf the browser didn\'t open, visit: https://claude.ai/oauth/authorize?code=true&state=fake\nPaste code here if prompted > ');
  await new Promise((resolve) => {
    let typed = '';
    process.stdin.on('data', (chunk) => {
      typed += chunk;
      if (!typed.includes('\n')) return;
      const code = typed.trim();
      typed = '';
      if (!code.includes('#')) { process.stderr.write('That doesn\'t look like the full code. Copy all of it, including the # in the middle.\n'); return; }
      if (code.startsWith('used-code')) { process.stderr.write('Couldn\'t log in: That code wasn\'t accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.\n'); process.exit(1); } // 2.1.358
      if (code.startsWith('no-network')) { process.stderr.write('Login failed: connect ETIMEDOUT\n'); process.exit(1); }
      if (!code.startsWith('good-code')) { process.stderr.write('Login failed: Request failed with status code 400\n'); process.exit(1); }
      if (ENDS && code !== 'good-code#unsaved') writeFileSync(ENDS, inHours(30 * 24));
      process.stdout.write('Login successful.\n');
      resolve();
    });
  });
  process.exit(0);
}
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const has = (name) => args.includes(name);
// --fork-session gives the continued conversation a new id, as the real CLI does.
const sessionId = (has('--fork-session') ? null : flag('--resume')) || randomUUID();
export const MODELS = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], supportsFastMode: true },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Fastest', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
  { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'Old' },
];
const RESOLVED = Object.fromEntries(MODELS.map((m) => [m.value, m.resolvedModel]));
const runtimeModel = process.env.FAKE_WRONG_MODEL || RESOLVED[flag('--model') || 'default'] || flag('--model');
// The model's own window, and the one with its 1M context turned off through --settings.
const settings = flag('--settings') ? JSON.parse(flag('--settings')) : {};
const contextWindow = settings.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT === '1' || /-4-/.test(runtimeModel) ? 200000 : 1000000;
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const pending = new Map();
let interrupted = false;
let slowTimer = null;
const queue = [];
let busy = false;
let wake = null;
let backgroundRunning = false;
let stdinEnded = false;
let hooks = []; // PreToolUse matchers registered with `initialize`

const textOf = (content) => (typeof content === 'string' ? content
  : content.map((b) => (b.type === 'text' ? b.text : `[${b.type}:${b.source?.media_type}]`)).join(' '));

/** --replay-user-messages: each user message is echoed (with its uuid) when it is taken in. */
function replay(m) {
  if (has('--replay-user-messages')) out({ type: 'user', isReplay: true, uuid: m.uuid, message: m.message, session_id: sessionId });
}

function take(m) {
  if (busy) {
    queue.push(m);
    wake?.();
    return;
  }
  busy = true;
  // The real CLI echoes a slash command only after running it.
  const command = textOf(m.message.content).startsWith('/');
  if (!command && !m.notification) replay(m);
  onUser(m.message.content).then((keepBusy) => {
    if (command) replay(m);
    return keepBusy;
  }).then((keepBusy) => {
    if (keepBusy) return;
    busy = false;
    const next = queue.shift();
    if (next) take(next);
  });
}

function result(text, extra = {}) {
  out({
    type: 'result', subtype: 'success', is_error: false, result: text, session_id: sessionId, permission_denials: [],
    total_cost_usd: 0.0125, duration_ms: 1200,
    modelUsage: { [runtimeModel]: { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 300, cacheCreationInputTokens: 40, costUSD: 0.0125, contextWindow } },
    ...extra,
  });
}

function streamText(id, chunks, usage = undefined) {
  out({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
  for (const t of chunks) out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } } });
  out({ type: 'assistant', uuid: randomUUID(), message: { id, model: runtimeModel, content: [{ type: 'text', text: chunks.join('') }], usage } });
}

function askPermission(toolName, input) {
  const requestId = randomUUID();
  out({ type: 'control_request', request_id: requestId, request: {
    subtype: 'can_use_tool', tool_name: toolName, input, description: 'echo hi', tool_use_id: 'toolu_1',
    decision_reason: 'Process substitution requires manual approval', decision_reason_type: 'safetyCheck',
    permission_suggestions: [{ type: 'addRules', rules: [{ toolName }], behavior: 'allow', destination: 'localSettings' }],
  } });
  return new Promise((resolve) => pending.set(requestId, resolve));
}

/** Asks the hooks for a tool and waits, as the real CLI does; false when one gives no answer in time. */
async function hooksPass(name, input, toolUseId) {
  for (const { matcher, hookCallbackIds, timeout } of hooks) {
    if (matcher && !new RegExp(`^(?:${matcher})$`).test(name)) continue;
    for (const callback_id of hookCallbackIds) {
      const requestId = randomUUID();
      out({ type: 'control_request', request_id: requestId, request: { subtype: 'hook_callback', callback_id, tool_use_id: toolUseId,
        input: { hook_event_name: 'PreToolUse', cwd: process.cwd(), tool_name: name, tool_input: input } } });
      const answered = new Promise((resolve) => pending.set(requestId, () => resolve(true)));
      if (!await Promise.race([answered, sleep(timeout * 1000)])) return false;
    }
  }
  return true;
}

async function fileStep(step, i) {
  if (step.wait) { await sleep(step.wait); return; }
  const file_path = step.run ? null : fullPath(pathOf(step));
  const [name, input] = step.run ? ['Bash', { command: step.run }] : step.read ? ['Read', { file_path }]
    : step.edit ? ['Edit', { file_path, old_string: step.from, new_string: step.to }] : ['Write', { file_path, content: step.text }];
  const id = `toolu_f${i}`;
  const parent = step.sub ? { parent_tool_use_id: 'toolu_agent' } : {};
  if (step.late) change(step);
  out({ type: 'assistant', ...parent, message: { id: `msg_f${i}`, content: [{ type: 'tool_use', id, name, input }] } });
  const go = await hooksPass(name, input, id);
  if (step.run) await sleep(START_MS);
  if (go && !step.late) change(step);
  out({ type: 'user', ...parent, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: !go, content: go ? 'ok' : 'hook timed out' }] } });
}

/** Resolves true while the turn keeps running in the background (slow). */
async function onUser(content) {
  const text = textOf(content);
  out({ type: 'system', subtype: 'init', session_id: sessionId, model: runtimeModel });
  // FAKE_CLAUDE_RATE: a JSON file with what the reply says of the plan (`rate_limit_info`).
  if (process.env.FAKE_CLAUDE_RATE) out({ type: 'rate_limit_event', rate_limit_info: JSON.parse(readFileSync(process.env.FAKE_CLAUDE_RATE, 'utf8')), session_id: sessionId });
  if (has('--safe-mode') && isTitlePrompt(text)) {
    const answer = await fakeTitle(text, { by: 'claude', args, cwd: process.cwd(), system: flag('--system-prompt') });
    if (answer.text) result(answer.text);
    else if (answer.error) out({ type: 'result', subtype: 'success', is_error: true, result: answer.error, session_id: sessionId, permission_denials: [] });
    return !answer.text && !answer.error;
  }
  if (has('--safe-mode')) { // 发送前翻译 (translate.js): "translates" by tagging what is between the tags
    const source = text.replace(/^<source-[0-9a-f]+>\n|\n<\/source-[0-9a-f]+>$/g, '');
    if (process.env.FAKE_TRANSLATE_LOG) appendFileSync(process.env.FAKE_TRANSLATE_LOG, `${JSON.stringify({ args, cwd: process.cwd(), source })}\n`);
    if (source.includes('translate-slow')) return true; // until it is killed
    if (source.includes('translate-quota')) {
      out({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit · resets 3pm", session_id: sessionId, permission_denials: [] });
      return;
    }
    if (source.includes('translate-delay')) await new Promise((r) => setTimeout(r, 1500));
    result(`EN: ${source}`);
    return;
  }
  const steps = stepsIn(text);
  if (steps) {
    for (const [i, step] of steps.entries()) await fileStep(step, i);
    streamText('msg_files', ['files done']);
    result('files done');
    return;
  }
  if (text.includes('crash')) process.exit(3);
  if (isMcpPrompt(text)) {
    // --mcp-config: a file (or JSON text), as the real CLI takes it.
    const cfgArg = flag('--mcp-config') || '{}';
    const file = existsSync(cfgArg) ? cfgArg : '';
    const s = `${await mcpPrompt(text, JSON.parse(file ? readFileSync(file, 'utf8') : cfgArg).mcpServers)} FILE:${file}`;
    streamText('msg_m', [s]);
    result(s);
    return;
  }
  if (text.includes('nobalance')) {
    // What the CLI reports for an API account with no balance left.
    const s = 'Failed to authenticate. API Error: 403 Insufficient account balance';
    streamText('msg_b', [s]);
    out({ type: 'result', subtype: 'success', is_error: true, result: s, session_id: sessionId, permission_denials: [] });
    return;
  }
  // With FAKE_CLAUDE_USAGE the limit lasts for as long as that file says one is used up.
  if (text.includes('claude-limit') && !(process.env.FAKE_CLAUDE_USAGE && JSON.parse(readFileSync(process.env.FAKE_CLAUDE_USAGE, 'utf8')).every((l) => l.percent < 100))) {
    if (text.includes('after-work')) {
      for (const [id, name, input] of [['step1', 'Bash', { command: 'npm test' }], ['step2', 'Edit', { file_path: 'notes.md' }]]) {
        out({ type: 'assistant', message: { id, content: [{ type: 'tool_use', id, name, input }] } });
        out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
      }
      streamText('msg_partial', ['checked highlights']);
    }
    // What Claude Code says once the plan's limit is reached.
    const s = "You've hit your limit · resets 3pm (Asia/Shanghai)";
    streamText('msg_l', [s]);
    out({ type: 'result', subtype: 'success', is_error: true, result: s, session_id: sessionId, permission_denials: [] });
    return;
  }
  if (text.startsWith('compact-twice')) {
    for (const pre_tokens of [366900, 367100]) {
      out({ type: 'system', subtype: 'status', status: 'compacting', session_id: sessionId });
      out({ type: 'system', subtype: 'compact_boundary', session_id: sessionId, uuid: randomUUID(),
        compact_metadata: { trigger: 'auto', pre_tokens, post_tokens: 90000 } });
    }
  }
  if (text.startsWith('/compact')) {
    out({ type: 'system', subtype: 'status', status: 'compacting', session_id: sessionId, uuid: randomUUID() });
    out({ type: 'system', subtype: 'status', status: null, compact_result: 'success', session_id: sessionId, uuid: randomUUID() });
    out({ type: 'system', subtype: 'compact_boundary', session_id: sessionId, uuid: randomUUID(), compact_metadata: { trigger: 'manual', pre_tokens: 21627, post_tokens: 6081, duration_ms: 900 } });
    out({ type: 'user', message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' }, session_id: sessionId, uuid: 'replay-uuid', isReplay: true });
    result('', { local_command: 'compact', total_cost_usd: 0.05 });
    return;
  }
  if (text.includes('slow')) {
    out({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_slow' } } });
    let n = 0;
    slowTimer = setInterval(() => {
      if (interrupted) return;
      n += 1;
      out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `第${n}行\n` } } });
    }, 40);
    return true;
  }
  if (text === '__task_notification') {
    streamText('msg_b2', ['woke']);
    result('woke');
    backgroundRunning = false;
    if (stdinEnded) setImmediate(() => process.exit(0));
    return;
  }
  if (text.includes('background')) {
    // Ends the turn with a background task running; its completion starts one more turn, and
    // the process keeps running for it even after stdin ends, as the CLI does.
    backgroundRunning = true;
    const announce = () => out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash' }], session_id: sessionId });
    if (text === 'late-background') {
      out({ type: 'user', tool_use_result: { backgroundTaskId: 'b1' }, message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tool_b1', content: 'Command running in background with ID: b1.' },
      ] } });
      setTimeout(announce, 1000);
    } else announce();
    streamText('msg_b1', ['waiting']);
    result('waiting');
    setTimeout(() => {
      out({ type: 'system', subtype: 'background_tasks_changed', tasks: [], session_id: sessionId });
      take({ notification: true, message: { content: '__task_notification' } });
    }, Number(process.env.FAKE_BACKGROUND_MS || 1500));
    return;
  }
  if (text.includes('steps')) {
    // One tool step that lasts until a follow-up is queued (or 3 s), then the queue is taken in.
    out({ type: 'assistant', uuid: randomUUID(), message: { id: 'msg_s1', model: runtimeModel, content: [{ type: 'tool_use', id: 'toolu_s', name: 'Bash', input: { command: 'sleep 1' } }] } });
    await new Promise((resolve) => {
      wake = resolve;
      if (queue.length) resolve();
      setTimeout(resolve, 3000);
    });
    wake = null;
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_s', content: 'ok' }] } });
    const added = queue.splice(0).map((q) => { replay(q); return textOf(q.message.content); });
    streamText('msg_s2', [`done${added.map((t) => ` +${t}`).join('')}`]);
    result('done');
    return false;
  }
  if (text.includes('tool')) {
    out({ type: 'assistant', message: { id: 'msg_t1', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi' } }] } });
    const decision = await askPermission('Bash', { command: 'echo hi' });
    const allowed = decision.behavior === 'allow';
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: !allowed, content: allowed ? 'hi' : decision.message } ] } });
    const rules = decision.updatedPermissions?.map((u) => `${u.destination}:${u.rules[0].toolName}`).join(',');
    const word = allowed ? `allowed${rules ? `+${rules}` : ''}` : 'denied';
    streamText('msg_t2', [word]);
    result(word);
    return;
  }
  if (text.includes('args-settings')) {
    const allSettings = [];
    for (let i = 0; i < args.length; i += 1) if (args[i] === '--settings') allSettings.push(args[i + 1]);
    const s = `settingsCount=${allSettings.length} settings=${allSettings[0] || ''}`;
    streamText('msg_as', [s], { input_tokens: 20000, output_tokens: 100 });
    result(s);
    return;
  }
  if (text.includes('args')) {
    const s = `resume=${flag('--resume') || ''} at=${flag('--resume-session-at') || ''} fork=${has('--fork-session')} model=${flag('--model') || ''} effort=${flag('--effort') || ''} mode=${flag('--permission-mode')} prompt=${flag('--permission-prompt-tool')}`;
    streamText('msg_a', [s]);
    result(s);
    return;
  }
  if (text.includes('handoff?')) {
    const s = `system=${flag('--append-system-prompt') || ''}`;
    streamText('msg_h', [s]);
    result(s);
    return;
  }
  if (text.includes('btw?')) {
    // A side question: report how it was started (read-only, throwaway fork, progress as text).
    const s = `tools=${flag('--tools')} mode=${flag('--permission-mode')} strict=${has('--strict-mcp-config')} persist=${!has('--no-session-persistence')} resume=${flag('--resume') || ''} fork=${has('--fork-session')} effort=${flag('--effort') || ''} progress=${(flag('--append-system-prompt') || '').includes('主任务当前这一轮')}`;
    streamText('msg_q', [s.slice(0, 20), s.slice(20)]);
    result(s);
    return;
  }
  if (text.includes('whoami?')) {
    const s = `config=${process.env.CLAUDE_CONFIG_DIR || '-'}`;
    streamText('msg_w', [s]);
    result(s);
    return;
  }
  if (text.includes('cwd?')) {
    const s = `cwd=${process.cwd()}`;
    streamText('msg_c', [s]);
    result(s);
    return;
  }
  if (text.includes('echo')) {
    streamText('msg_e', [`echo:${text}`]);
    result('echo');
    return;
  }
  streamText('msg_1', ['你好，', '世界']);
  result('你好，世界');
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.type === 'control_request' && m.request.subtype === 'initialize') {
      hooks = m.request.hooks?.PreToolUse || [];
      const unlogged = (process.env.FAKE_UNLOGGED_DIRS || '').split(',').filter(Boolean).includes(process.env.CLAUDE_CONFIG_DIR || '');
      tell('initialize');
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {
        models: MODELS,
        account: unlogged
          ? { email: null, organization: null, subscriptionType: null, apiProvider: 'firstParty' }
          : { email: process.env.CLAUDE_CONFIG_DIR ? `${basename(process.env.CLAUDE_CONFIG_DIR)}@example.test` : 'owner@example.test', organization: 'Test Org', subscriptionType: 'Claude Pro', apiProvider: 'firstParty' },
        claude_code_version: process.env.FAKE_CLAUDE_VERSION || '9.9.9',
        commands: [
          { name: 'compact', description: 'Free up context', argumentHint: '<instructions>' },
          { name: 'usage', description: 'Show plan usage', argumentHint: '' },
          { name: '__internal', description: 'hidden', argumentHint: '' },
        ],
      } } });
    } else if (m.type === 'control_request' && m.request.subtype === 'get_usage') {
      tell('get_usage');
      const limits = usageFile();
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {
        subscription_type: 'pro', rate_limits_available: true, rate_limits: limits && { extra_usage: { is_enabled: false }, limits },
      } } });
    } else if (m.type === 'control_request' && m.request.subtype === 'get_context_usage') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {
        categories: [
          { id: 'system_prompt', name: 'System prompt', tokens: 3201, kind: 'used' },
          { id: 'system_tools_deferred', name: 'System tools (deferred)', tokens: 15070, kind: 'deferred' },
          { id: 'messages', name: 'Messages', tokens: flag('--resume') ? 168703 : 0, kind: 'used' },
          { id: 'free_space', name: 'Free space', tokens: 784796, kind: 'free' },
        ],
        totalTokens: flag('--resume') ? 182204 : 13500, maxTokens: contextWindow, percentage: flag('--resume') ? 18 : 1, model: runtimeModel,
        args: { resume: flag('--resume'), at: flag('--resume-session-at'), fork: has('--fork-session'), persist: !has('--no-session-persistence') },
      } } });
    } else if (m.type === 'control_request' && m.request.subtype === 'interrupt') {
      interrupted = true;
      clearInterval(slowTimer);
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: sessionId, permission_denials: [] });
    } else if (m.type === 'control_response') {
      pending.get(m.response.request_id)?.(m.response.response);
      pending.delete(m.response.request_id);
    } else if (m.type === 'user') {
      take(m);
    }
  }
});
process.stdin.on('end', () => {
  stdinEnded = true;
  if ((!slowTimer || interrupted) && !backgroundRunning) process.exit(0);
});
process.on('SIGTERM', () => process.exit(143));
