import readline from 'node:readline';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve as fullPath } from 'node:path';
import { START_MS, change, pathOf, readText, sleep, stepsIn } from './fake-files.mjs';
import { fromAcp, isMcpPrompt, mcpPrompt } from './fake-mcp-call.mjs';
import { fakeTitle, isTitlePrompt } from './fake-title.mjs';
import { fakeHeard, heardStart } from './fake-heard.mjs';

const args = process.argv.slice(2);
const steerMode = args.includes('--enable-steer') || process.env.FAKE_AGY_STEER === '1';
const withTier = args.includes('--with-tier');
const rejectConcurrent = args.includes('--reject-steer');
if (args[0] === '--version') {
  process.stdout.write(steerMode ? '1.5.31\n' : '1.5.26-fake\n');
  process.exit(0);
}
if (args[0] === 'login') {
  // `agy login --no-browser` (fake-agy-login.mjs exits the process; the ACP part below never runs).
  await import('./fake-agy-login.mjs');
  await new Promise(() => {});
}
if (args[0] === 'usage') {
  if (process.env.FAKE_AGY_LOG) appendFileSync(process.env.FAKE_AGY_LOG, 'usage\n');
  const home = process.env.HOME || '';
  const link = join(home, '.gemini');
  if (existsSync(join(link, 'fake-no-quota'))) {
    process.stderr.write('oauth2: "invalid_grant" sensitive-diagnostic');
    process.exit(1);
  }
  const isLink = existsSync(link) && lstatSync(link).isSymbolicLink();
  process.stdout.write(`Checking Antigravity quota (symlink=${isLink})...\n`);
  process.stdout.write(`${JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        // FAKE_AGY_USAGE: a JSON file with the groups to report.
        groups: process.env.FAKE_AGY_USAGE ? JSON.parse(readFileSync(process.env.FAKE_AGY_USAGE, 'utf8')) : [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.72, reset_time: new Date(Date.now() + 3 * 3600_000).toISOString() },
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.996, reset_time: new Date(Date.now() + 90 * 3600_000).toISOString() },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.85, reset_time: new Date(Date.now() + 90 * 3600_000).toISOString() },
            ],
          },
        ],
      },
    },
  })}\n`);
  process.exit(0);
}

const dirIdx = args.indexOf('--gemini-dir');
// Without --gemini-dir (`agy` on another computer, its own login) the CLI's default: ~/.gemini.
const geminiDir = dirIdx >= 0 ? args[dirIdx + 1] : args[0] === 'acp' && process.env.HOME ? join(process.env.HOME, '.gemini') : '';
if (geminiDir) mkdirSync(geminiDir, { recursive: true });
const storePath = geminiDir ? join(geminiDir, 'fake-acp-sessions.json') : '';
const loadSessions = () => {
  if (!storePath || !existsSync(storePath)) return {};
  try { return JSON.parse(readFileSync(storePath, 'utf8')); } catch { return {}; }
};
const saveSessions = (data) => {
  if (storePath) writeFileSync(storePath, JSON.stringify(data));
};
// Once Google blocks the account, every prompt (the readiness probe too) gets the notice.
const blockedPath = geminiDir ? join(geminiDir, 'fake-blocked') : '';
const blocked = () => Boolean(blockedPath) && existsSync(blockedPath);
// The same once its sign-in is over.
const SIGNED_OUT = 'Authentication expired. Please log back in.';
const signedOutPath = geminiDir ? join(geminiDir, 'fake-signed-out') : '';

let seq = 0;
let sessionId = 'fake-gemini-session';
let model = 'gemini-test-high';
let mode = 'default';
let systemAppend = '';
let permission = null;
let mcpServers = {};
let sessionCwd = '';
let serviceTier = 'standard';
let activePrompt = null; // { id, text, timer }

const AVAILABLE_MODELS = [
  { modelId: 'gemini-test-high', name: 'Gemini Test (High)' },
  { modelId: 'gemini-test-xhigh', name: 'Gemini Test (XHigh)' },
  { modelId: 'gemini-test-medium', name: 'Gemini Test (Medium)' },
  { modelId: 'gemini-test-low', name: 'Gemini Test (Low)' },
  { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { modelId: 'claude-test-high', name: 'Claude Test (High)' },
  { modelId: 'claude-test-medium', name: 'Claude Test (Medium)' },
  { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
  { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
];

const CONFIG_OPTIONS = [
  {
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-test',
    options: [
      { value: 'gemini-test', name: 'Gemini Test' },
      { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
      { value: 'claude-test', name: 'Claude Test' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ],
  },
  {
    id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' },
    ],
  },
];

const emit = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const update = (u) => emit({ method: 'session/update', params: { sessionId, update: u } });

const sessionPayload = () => ({
  sessionId,
  models: { currentModelId: 'gemini-test-high', availableModels: AVAILABLE_MODELS },
  modes: { currentModeId: mode, availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'auto' }, { id: 'plan' }] },
  configOptions: withTier ? [
    ...CONFIG_OPTIONS,
    { id: 'service_tier', name: 'Speed', category: 'service_tier', type: 'select', currentValue: serviceTier, options: [
      { value: 'standard', name: 'Standard' },
      { value: 'fast', name: 'Fast', description: 'Priority inference' },
    ] },
  ] : CONFIG_OPTIONS,
  _meta: { antigravity: { tier: { name: 'Fake Starter Tier', id: 'free-tier' } } },
});

const answer = (id, text) => {
  const sessions = loadSessions();
  sessions[sessionId] = (sessions[sessionId] || 0) + 1;
  saveSessions(sessions);
  update({ sessionUpdate: 'usage_update', used: 14200, size: 1000000 });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  emit({ id, result: { stopReason: 'end_turn' } });
};

const allowed = new Map();
/** File work as Antigravity reports it: a call that names the file, then its end with the change as a diff. */
async function fileStep(step, i) {
  if (step.wait) { await sleep(step.wait); return; }
  const toolCallId = `tc-f${i}`;
  if (step.run) {
    if (step.late) change(step);
    update({ sessionUpdate: 'tool_call', toolCallId, kind: 'execute', title: step.run, rawInput: { CommandLine: step.run }, status: 'in_progress' });
    await sleep(START_MS);
    if (!step.late) change(step);
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
    return;
  }
  const path = fullPath(pathOf(step));
  const call = { toolCallId, kind: step.read ? 'read' : 'edit', title: path, locations: [{ path }] };
  if (step.read) {
    update({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
    await sleep(START_MS);
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
    return;
  }
  const before = readText(path);
  if (step.late) change(step);
  update({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
  if (step.ask) {
    const id = `ask-${i}`;
    const answer = await new Promise((done) => {
      allowed.set(id, done);
      emit({ id, method: 'session/request_permission', params: { toolCall: call, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] } });
    });
    if (answer?.outcome?.optionId !== 'yes') { update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' }); return; }
  } else if (!step.late) await sleep(START_MS);
  if (!step.late) change(step);
  const diff = step.hunk ? { oldText: step.from, newText: step.to } : { ...(before === null ? {} : { oldText: before }), newText: readText(path) ?? '' };
  update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'diff', path, ...diff }] });
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (allowed.has(m.id)) { allowed.get(m.id)(m.result); allowed.delete(m.id); return; }
  if (m.id === 'permission-1') {
    if (m.result?.outcome?.optionId !== 'yes') {
      answer(permission, 'DENIED');
      return;
    }
    // Ask a second command permission to test per-run `allow_run` ("本次回复内都允许").
    emit({
      id: 'permission-2', method: 'session/request_permission',
      params: {
        toolCall: { kind: 'execute', title: 'Run second command', rawInput: { command: 'echo two' } },
        options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }, { optionId: 'no', kind: 'reject_once' }],
      },
    });
    return;
  }
  if (m.id === 'permission-2') {
    const opt = m.result?.outcome?.optionId;
    answer(permission, opt === 'yes' ? 'ALLOWED' : opt === 'always' ? 'LEAKED_ALWAYS' : 'DENIED_SECOND');
    return;
  }

  switch (m.method) {
    case 'initialize':
      heardStart();
      emit({
        id: m.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: steerMode ? '1.5.31' : '1.5.26-fake' },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { audio: !process.env.FAKE_AGY_DEAF },
            sessionCapabilities: { resume: {}, fork: {} },
            _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
          },
        },
      });
      break;
    case 'session/new': {
      if (geminiDir && existsSync(join(geminiDir, 'fake-no-quota'))) {
        emit({ id: m.id, error: { code: -32603, message: 'oauth2: "invalid_grant" sensitive-diagnostic' } });
        break;
      }
      // What agy says without a login (over SSH it cannot use the desktop's).
      if (process.env.FAKE_AGY_LOGGED_OUT) { emit({ id: m.id, error: { code: -32000, message: 'Authentication required' } }); break; }
      const sessions = loadSessions();
      sessionId = `fake-agy-${Date.now()}-${++seq}`;
      sessions[sessionId] = 0;
      saveSessions(sessions);
      mcpServers = fromAcp(m.params?.mcpServers);
      sessionCwd = m.params?.cwd || sessionCwd;
      systemAppend = m.params?._meta?.antigravity?.systemPrompt?.append || '';
      emit({ id: m.id, result: sessionPayload() });
      if (steerMode) {
        setTimeout(() => update({
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'goal', description: '长跑自主目标模式', input: { hint: '<目标>' } },
            { name: 'plan', description: '分步方案规划' },
            { name: 'boost', description: '深度推理与多视角复核' },
          ],
        }), 15);
      }
      break;
    }
    case 'session/resume': {
      const sessions = loadSessions();
      const target = m.params?.sessionId;
      if (!(target in sessions)) {
        emit({ id: m.id, error: { code: -32004, message: 'Session not found' } });
        break;
      }
      sessionId = target;
      mcpServers = fromAcp(m.params?.mcpServers);
      sessionCwd = m.params?.cwd || sessionCwd;
      systemAppend = m.params?._meta?.antigravity?.systemPrompt?.append || '';
      emit({ id: m.id, result: sessionPayload() });
      break;
    }
    case 'session/fork': {
      const sessions = loadSessions();
      const target = m.params?.sessionId;
      if (!(target in sessions)) {
        emit({ id: m.id, error: { code: -32004, message: 'Session not found' } });
        break;
      }
      sessionId = `fork-${target}-${++seq}`;
      sessions[sessionId] = sessions[target];
      saveSessions(sessions);
      systemAppend = m.params?._meta?.antigravity?.systemPrompt?.append || '';
      emit({ id: m.id, result: sessionPayload() });
      break;
    }
    case 'session/set_model':
      model = m.params.modelId;
      emit({ id: m.id, result: {} });
      break;
    case 'session/set_mode':
      mode = m.params.modeId;
      emit({ id: m.id, result: {} });
      break;
    case 'session/set_config_option':
      if (m.params.configId === 'service_tier') serviceTier = m.params.value;
      emit({ id: m.id, result: {} });
      break;
    case 'session/prompt': {
      const text = m.params.prompt.at(-1)?.text || '';
      const sound = m.params.prompt.find((b) => b.type === 'audio');
      if (sound) {
        fakeHeard(sound, { model, mode, systemAppend, text }).then(({ text: said, error }) => {
          if (error) emit({ id: m.id, error: { code: -32603, message: error } }); else if (said !== undefined) answer(m.id, said);
        });
        break;
      }
      if (activePrompt && steerMode) {
        if (rejectConcurrent) {
          emit({ id: m.id, error: { code: -32600, message: 'Prompt already in progress' } });
          break;
        }
        const prev = activePrompt;
        clearTimeout(prev.timer);
        // Real agy >= 1.5.30 immediately ends p1 (superseded, no usage) and continues under p2.
        emit({ id: prev.id, result: { stopReason: 'end_turn' } });
        const nextText = `${prev.text}+${text}`;
        activePrompt = {
          id: m.id,
          text: nextText,
          timer: setTimeout(() => {
            activePrompt = null;
            update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-steer', kind: 'execute', status: 'completed' });
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `AGY_STEERED:${nextText}` } });
            emit({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 25 } } });
          }, 90),
        };
        break;
      }
      const sessions = loadSessions();
      const priorTurns = sessions[sessionId] || 0;
      if (blocked()) {
        answer(m.id, '⚠ Verification Required');
      } else if (signedOutPath && (text === 'sign-out' || existsSync(signedOutPath))) {
        writeFileSync(signedOutPath, '1');
        answer(m.id, SIGNED_OUT);
      } else if (text === 'mention sign-out') {
        answer(m.id, `网站上的提示是：\n${SIGNED_OUT}`);
      } else if (text.includes('<source-')) { // 发送前翻译 (translate.js)
        if (text.includes('translate-quota')) answer(m.id, '\n⚠ Individual quota reached. Resets in 3h.\n');
        else if (text.includes('translate-tool')) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'tc-tr', kind: 'execute', title: 'ls', rawInput: { command: 'ls' }, status: 'in_progress' });
          answer(m.id, 'ran it');
        } else answer(m.id, 'EN-AGY');
      } else if (isTitlePrompt(text)) {
        fakeTitle(text, { by: 'gemini', args, model, mode, system: systemAppend }).then((a) => {
          if (a.tool) update({ sessionUpdate: 'tool_call', toolCallId: 'tc-title', kind: 'execute', title: 'ls', rawInput: { command: 'ls' }, status: 'in_progress' });
          else if (a.error) answer(m.id, `\n⚠ ${a.error}\n`); // how agy reports its own trouble
          else if (a.text) answer(m.id, a.text);
        });
      } else if (text === 'handoff?') {
        answer(m.id, `system=${systemAppend}`);
      } else if (stepsIn(text)) {
        (async () => { for (const [i, step] of stepsIn(text).entries()) await fileStep(step, i); answer(m.id, 'files done'); })();
      } else if (text === 'tier?') {
        answer(m.id, `ACP_TIER:${serviceTier}`);
      } else if (text === 'steer-slow') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'tc-steer', kind: 'execute', title: 'Run slow check', rawInput: { command: 'sleep 1' }, status: 'in_progress' });
        activePrompt = {
          id: m.id,
          text,
          timer: setTimeout(() => {
            activePrompt = null;
            update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-steer', kind: 'execute', status: 'completed' });
            answer(m.id, 'STEER_SLOW_DONE');
          }, 1200),
        };
      } else if (text.startsWith('Reply with exactly MAMBABOT_READY')) {
        answer(m.id, model.startsWith('gemini-') ? 'MAMBABOT_READY' : `CHECK_ON:${model}`);
      } else if (isMcpPrompt(text)) {
        mcpPrompt(text, mcpServers).then((t) => answer(m.id, t));
      } else if (text === 'cwd?') {
        answer(m.id, `CWD:${process.cwd()} SESSION_CWD:${sessionCwd}`);
      } else if (text === 'which model') {
        answer(m.id, `MODEL:${model}`);
      } else if (text === 'session info') {
        answer(m.id, `SID:${sessionId} PRIOR:${priorTurns} SYS:${Boolean(systemAppend)} PARTS:${m.params.prompt.length}`);
      } else if (text.includes('btw side')) {
        answer(m.id, `AGY_SIDE:${sessionId.startsWith('fork-')}:${priorTurns}:${mode}`);
      } else if (text === 'run bash tool') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', kind: 'execute', title: 'List workspace', rawInput: { command: 'ls -la' }, status: 'in_progress' });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', kind: 'execute', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'total 42' } }] });
        answer(m.id, 'TOOL_OK');
      } else if (text === 'mcp form safe') {
        permission = m.id;
        emit({ id: 'permission-2', method: 'session/request_permission', params: {
          toolCall: { kind: 'other', title: 'assistant-tasks · get_failover_chain' },
          options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
        } });
      } else if (text === 'ask permission') {
        permission = m.id;
        emit({
          id: 'permission-1', method: 'session/request_permission',
          params: {
            toolCall: { kind: 'execute', title: 'Run test command', rawInput: { command: 'echo one' } },
            options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }, { optionId: 'no', kind: 'reject_once' }],
          },
        });
      } else if (text.startsWith('agy-limit') && !(process.env.FAKE_AGY_USAGE && JSON.parse(readFileSync(process.env.FAKE_AGY_USAGE, 'utf8'))[0].buckets[0].remaining_fraction > 0)) {
        // As the real one: the last line of the answer, and the turn ends as if done.
        answer(m.id, '先查了一遍日志。\n\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 29m43s.');
      } else if (text === 'mention limit') {
        answer(m.id, '网站上的提示是：\n⚠ Daily limit reached');
      } else if (text === 'mention verification') {
        answer(m.id, 'Instagram 要求真人验证，未重试发帖');
      } else if (text === 'verification') {
        if (blockedPath) writeFileSync(blockedPath, '1');
        answer(m.id, '⚠ Verification Required');
      } else if (/^count(?:\n\n|$)/.test(text)) { // also from a scheduled task, which adds a note
        let n = 0;
        const gate = process.env.FAKE_AGY_FINISH_AFTER;
        const timer = setInterval(() => {
          if (n === 59 && gate && !existsSync(gate)) return;
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `第${++n}行\n` } });
          if (n < 60) return;
          clearInterval(timer);
          emit({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 7 } } });
        }, 50);
      } else if (text === 'slow') {
        setTimeout(() => answer(m.id, 'SLOW'), 300);
      } else if (text === 'capture context') {
        answer(m.id, JSON.stringify(m.params.prompt));
      } else {
        answer(m.id, `GEMINI:${text}`);
      }
      break;
    }
    case 'session/cancel':
      process.exit(0);
      break;
    default:
      emit({ id: m.id, error: { code: -32601, message: 'Unsupported test request' } });
  }
});
