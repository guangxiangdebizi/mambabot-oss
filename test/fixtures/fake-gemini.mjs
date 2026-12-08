import readline from 'node:readline';
const emit = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const update = (u) => emit({ method: 'session/update', params: { sessionId: 'fake-gemini-session', update: u } });
let permission;
let model = 'gemini-test-high';
const answer = (id, text) => {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  emit({ id, result: { stopReason: 'end_turn' } });
};
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === 'permission') {
    answer(permission, m.result?.outcome?.optionId === 'yes' ? 'ALLOWED' : 'DENIED');
    return;
  }
  switch (m.method) {
    case 'initialize': emit({ id: m.id, result: { protocolVersion: 1, agentInfo: { version: 'fake' } } }); break;
    case 'session/new': emit({ id: m.id, result: { sessionId: 'fake-gemini-session', models: {
      currentModelId: 'gemini-test-high', availableModels: [
        { modelId: 'claude-test-high', name: 'Claude Test (High)' }, { modelId: 'gemini-test-high', name: 'Gemini Test' },
      ],
    }, _meta: { antigravity: { tier: { name: 'Fake Starter Tier', id: 'free-tier' } } } } }); break;
    case 'session/set_model': model = m.params.modelId; emit({ id: m.id, result: {} }); break;
    case 'session/set_mode': emit({ id: m.id, result: {} }); break;
    case 'session/prompt': {
      const text = m.params.prompt.at(-1)?.text || '';
      // The connection check must not spend the plan's Claude/GPT allowance.
      if (text.startsWith('Reply with exactly MAMBABOT_READY')) answer(m.id, model.startsWith('gemini-') ? 'MAMBABOT_READY' : `CHECK_ON:${model}`);
      else if (text === 'which model') answer(m.id, `MODEL:${model}`);
      else if (text === 'ask permission') {
        permission = m.id;
        emit({ id: 'permission', method: 'session/request_permission', params: { toolCall: { title: 'Run test command' }, options: [
          { optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' },
        ] } });
      } else if (text === 'verification') answer(m.id, '⚠ Verification Required');
      else if (text === 'slow') setTimeout(() => answer(m.id, 'SLOW'), 300);
      else if (text === 'capture context') answer(m.id, JSON.stringify(m.params.prompt));
      else answer(m.id, `GEMINI:${text}`);
      break;
    }
    case 'session/cancel': process.exit(0); break;
    default: emit({ id: m.id, error: { code: -32601, message: 'Unsupported test request' } });
  }
});
