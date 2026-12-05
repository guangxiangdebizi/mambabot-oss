import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';

if (process.argv.includes('usage')) {
  process.stdout.write(`${JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.77, reset_time: '2026-12-11T09:14:27Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.89, reset_time: '2026-12-05T04:12:39Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.57, reset_time: '2026-12-11T09:27:06Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  })}\n`);
  process.exit(0);
}

const dirIndex = process.argv.indexOf('--gemini-dir');
const dir = dirIndex >= 0 ? process.argv[dirIndex + 1] : '/tmp';
const store = join(dir || '/tmp', 'fake-gemini-sessions.json');
const loadSessions = () => (existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : {});
const saveSessions = (data) => writeFileSync(store, JSON.stringify(data));

const emit = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const update = (sessionId, u) => emit({ method: 'session/update', params: { sessionId, update: u } });

let permission;
let permissionSession = 'fake-gemini-session';

const modelsPayload = () => ({
  currentModelId: 'gemini-test-high',
  availableModels: [{ modelId: 'gemini-test-high', name: 'Gemini Test' }],
});

const modesPayload = (currentModeId = 'default') => ({
  currentModeId,
  availableModes: [
    { id: 'default', name: 'Default' },
    { id: 'accept-edits', name: 'Accept edits' },
    { id: 'plan', name: 'Plan' },
  ],
});

const answer = (id, sessionId, text) => {
  const sessions = loadSessions();
  const s = sessions[sessionId];
  if (s) {
    s.turns += 1;
    saveSessions(sessions);
  }
  update(sessionId, { sessionUpdate: 'usage_update', used: 1200 * (s?.turns || 1), size: 1048576 });
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  emit({
    id,
    result: {
      stopReason: 'end_turn',
      usage: { inputTokens: 120, outputTokens: 25, thoughtTokens: 5, cachedReadTokens: 40, cachedWriteTokens: 0 },
    },
  });
};

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === 'permission') {
    answer(permission, permissionSession, m.result?.outcome?.optionId === 'yes' ? 'ALLOWED' : 'DENIED');
    return;
  }
  switch (m.method) {
    case 'initialize':
      emit({
        id: m.id,
        result: {
          protocolVersion: 1,
          agentInfo: { version: 'fake-1.5' },
          agentCapabilities: {
            sessionCapabilities: { resume: {}, close: {}, fork: {} },
            _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
          },
        },
      });
      break;
    case 'session/new': {
      const sessions = loadSessions();
      const sessionId = `fake-gemini-session-${Object.keys(sessions).length + 1}`;
      sessions[sessionId] = { turns: 0, mode: 'default', append: m.params?._meta?.antigravity?.systemPrompt?.append || '' };
      saveSessions(sessions);
      emit({
        id: m.id,
        result: {
          sessionId,
          models: modelsPayload(),
          modes: modesPayload('default'),
          _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } },
        },
      });
      break;
    }
    case 'session/resume': {
      const sessions = loadSessions();
      const sid = m.params?.sessionId;
      const s = sessions[sid];
      if (!s) {
        emit({ id: m.id, error: { code: -32002, message: 'Session not found' } });
        break;
      }
      if (m.params?._meta?.antigravity?.systemPrompt?.append) {
        s.append = m.params._meta.antigravity.systemPrompt.append;
        saveSessions(sessions);
      }
      emit({
        id: m.id,
        result: {
          sessionId: sid,
          models: modelsPayload(),
          modes: modesPayload(s.mode),
          _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } },
        },
      });
      break;
    }
    case 'session/set_model':
      emit({ id: m.id, result: {} });
      break;
    case 'session/set_mode': {
      if (m.params?.modeId === 'auto') {
        emit({ id: m.id, error: { code: -32602, message: 'Auto mode is not available' } });
        break;
      }
      const sessions = loadSessions();
      const s = sessions[m.params?.sessionId];
      if (s && m.params?.modeId) {
        s.mode = m.params.modeId;
        saveSessions(sessions);
      }
      emit({ id: m.id, result: {} });
      break;
    }
    case 'session/close':
      emit({ id: m.id, result: {} });
      break;
    case 'session/prompt': {
      const sid = m.params.sessionId;
      const text = m.params.prompt.at(-1)?.text || '';
      const s = loadSessions()[sid];
      if (text.startsWith('Reply with exactly MAMBABOT_READY')) answer(m.id, sid, 'MAMBABOT_READY');
      else if (text === 'ask permission') {
        permission = m.id;
        permissionSession = sid;
        emit({
          id: 'permission',
          method: 'session/request_permission',
          params: {
            toolCall: { title: 'Run test command' },
            options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
          },
        });
      } else if (text === 'verification') answer(m.id, sid, '⚠ Verification Required');
      else if (text === 'slow') setTimeout(() => answer(m.id, sid, 'SLOW'), 300);
      else if (text === 'state') answer(m.id, sid, `SID:${sid} TURNS:${(s?.turns || 0) + 1} MODE:${s?.mode} HAS_SYS:${Boolean(s?.append)} FIRST:${text}`);
      else if (text === 'tool') {
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read README', kind: 'read', status: 'in_progress', rawInput: { path: 'README.md' } });
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'hello file' } }] });
        answer(m.id, sid, 'TOOL_OK');
      } else answer(m.id, sid, `GEMINI:${text}`);
      break;
    }
    case 'session/cancel':
      process.exit(0);
      break;
    default:
      emit({ id: m.id, error: { code: -32601, message: 'Unsupported test request' } });
  }
});
