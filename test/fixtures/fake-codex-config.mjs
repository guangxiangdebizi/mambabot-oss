// Stand-in for Codex in CLI-settings tests: `--version`, `app-server generate-json-schema --out`,
// and an app-server that knows config/read, config/batchWrite (checking types like Codex does),
// thread/start (its params are appended to $CODEX_HOME/thread-params.jsonl) and one-shot turns.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.177.3\n');
  process.exit(0);
}
if (args.includes('generate-json-schema')) {
  const out = args[args.indexOf('--out') + 1];
  mkdirSync(join(out, 'v2'), { recursive: true });
  writeFileSync(join(out, 'v2', 'ConfigReadResponse.json'), JSON.stringify({
    definitions: {
      ReasoningEffort: { type: 'string', minLength: 1, description: 'A reasoning effort advertised by the model.' },
      ReasoningSummary: { oneOf: [{ enum: ['auto', 'concise', 'detailed'], type: 'string' }, { enum: ['none'], type: 'string' }] },
      SandboxMode: { enum: ['read-only', 'workspace-write', 'danger-full-access'], type: 'string' },
      Config: {
        properties: {
          model_auto_compact_token_limit: { format: 'int64', type: ['integer', 'null'] },
          model_reasoning_effort: { anyOf: [{ $ref: '#/definitions/ReasoningEffort' }, { type: 'null' }] },
          model_reasoning_summary: { anyOf: [{ $ref: '#/definitions/ReasoningSummary' }, { type: 'null' }] },
          sandbox_mode: { anyOf: [{ $ref: '#/definitions/SandboxMode' }, { type: 'null' }] },
        },
      },
    },
  }));
  process.exit(0);
}

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const reply = (id, result) => send({ id, result });
const CONFIG = {
  model_auto_compact_token_limit: null, model_reasoning_effort: null, model_reasoning_summary: null, sandbox_mode: null,
  model_post_turn_compact_threshold_percent: null, background_terminal_max_timeout: 300000, hide_agent_reasoning: false,
  features: { fast_mode: true, ghost_commit: false }, mcp_servers: {}, history: { persistence: 'save-all', max_bytes: null },
};
const U8 = new Set(['model_post_turn_compact_threshold_percent']);
const INT = new Set(['model_auto_compact_token_limit', 'background_terminal_max_timeout']);
function invalid(edits) {
  for (const { keyPath, value } of edits) {
    if ((U8.has(keyPath) || INT.has(keyPath)) && value !== null && !Number.isInteger(value)) {
      return `Invalid configuration: invalid type: ${typeof value} ${JSON.stringify(value)}, expected ${U8.has(keyPath) ? 'u8' : 'i64'}\nin \`${keyPath}\`\n`;
    }
  }
  return null;
}
let thread = 0;
let turn = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (!m.method || m.id === undefined) return;
  switch (m.method) {
    case 'initialize': return reply(m.id, { userAgent: 'mambabot/0.177.3 (test)' });
    case 'config/read': return reply(m.id, { config: CONFIG, origins: {} });
    case 'config/batchWrite': {
      const bad = invalid(m.params.edits || []);
      return bad ? send({ id: m.id, error: { code: -32600, message: bad } }) : reply(m.id, { status: 'ok', version: 'x', filePath: 'config.toml' });
    }
    case 'account/read': return reply(m.id, { account: { type: 'chatgpt', email: 'codex@example.test', planType: 'plus' } });
    case 'account/rateLimits/read': return reply(m.id, {});
    case 'model/list': return reply(m.id, { data: [{ model: 'codex-test', displayName: 'Codex Test', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }] });
    case 'thread/start': case 'thread/resume': case 'thread/fork': {
      appendFileSync(join(process.env.CODEX_HOME || '.', 'thread-params.jsonl'), `${JSON.stringify({ method: m.method, config: m.params.config ?? null })}\n`);
      const bad = m.params.config && invalid(Object.entries(m.params.config).map(([keyPath, value]) => ({ keyPath, value })));
      if (bad) return send({ id: m.id, error: { code: -32600, message: `failed to load configuration: ${bad}` } });
      thread += 1;
      return reply(m.id, { thread: { id: `t-${process.pid}-${thread}` }, model: m.params.model || 'codex-test' });
    }
    case 'turn/start': {
      turn += 1;
      const id = `turn-${turn}`;
      const threadId = m.params.threadId;
      // MambaBot's connection check asks for an exact word.
      const said = (m.params.input || []).map((x) => x.text || '').join('');
      reply(m.id, { turn: { id } });
      send({ method: 'turn/started', params: { threadId, turn: { id } } });
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId: id, itemId: `msg-${id}`, delta: said.includes('MAMBABOT_READY') ? 'MAMBABOT_READY' : 'CONFIG-OK' } });
      send({ method: 'turn/completed', params: { threadId, turn: { id, status: 'completed' } } });
      return undefined;
    }
    default: return send({ id: m.id, error: { code: -32601, message: 'Unsupported fixture request' } });
  }
});
