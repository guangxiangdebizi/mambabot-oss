import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clip } from '../src/codex-protocol.js';
import { acpToolOutput, normalizeAcpTool } from '../src/gemini-protocol.js';
import { appendToolText, textSlice } from '../src/retained-text.js';
import { StreamTranslator, summarizeTool, toolDetail, toolDiff } from '../src/stream.js';

test('tool previews preserve UTF-16 boundaries, including either half of an emoji', () => {
  const text = 'x'.repeat(15999) + '🧩末尾';
  assert.equal(clip(text), text.slice(0, 16000));
  assert.equal(acpToolOutput(text), text.slice(0, 16000));
  assert.equal(textSlice(text, -3), text.slice(-3));
  for (const at of [0, 1, 15999, 16000, text.length]) {
    const before = text.slice(0, at);
    assert.equal(appendToolText(before, text.slice(at)), text.slice(0, 16000));
  }
  const multi = 'echo first line\n' + text;
  assert.equal(summarizeTool('Bash', { command: multi }), 'echo first line');
  assert.equal(normalizeAcpTool({ rawInput: { command: multi } }).summary, 'echo first line');
  const command = '中'.repeat(179) + '🧩';
  assert.equal(normalizeAcpTool({ rawInput: { command } }).summary, command.slice(0, 180));
  assert.equal(summarizeTool('Bash', { command }), command.slice(0, 139) + '…');
  assert.equal(toolDiff('Write', { content: text }).newText, text.slice(0, 8000));
  assert.equal(toolDetail('Bash', { command: text }), text.slice(0, 1500) + '\n…（已截断）');
});

test('Claude tool results retain both ends and the exact omitted count', () => {
  const msg = { parts: [] };
  const t = new StreamTranslator(msg, () => {});
  t.onAssistant({ content: [{ type: 'tool_use', name: 'Bash', id: 'tool', input: { command: 'echo test' } }] });
  const content = 'x'.repeat(7999) + '🧩' + '中'.repeat(9000);
  t.onUser({ content: [{ type: 'tool_result', tool_use_id: 'tool', content }] });
  assert.equal(msg.parts[0].output, content.slice(0, 8000) + '\n…（中间省略 1001 个字符）…\n' + content.slice(-8000));
});
