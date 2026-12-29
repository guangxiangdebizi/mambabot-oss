import test from 'node:test';
import assert from 'node:assert/strict';
import { matchConversation, searchInConversation } from '../src/search.js';

test('search covers terms across fields, preserving first-term excerpts, counts and active branches', () => {
  const conv = {
    title: '配置',
    leafId: 'b',
    messages: [
      { id: 'a', role: 'user', translation: { original: '配置\t日志' }, parts: [{ type: 'text', text: 'set log' }] },
      { id: 'b', parentId: 'a', role: 'assistant', parts: [
        { type: 'followup', translation: { original: '配置' }, text: 'set' },
        { type: 'tool', summary: 'Check', detail: 'log', output: ' OK\n\n成功 ' },
      ], attachments: [{ name: 'run.txt' }] },
      { id: 'c', parentId: 'a', role: 'assistant', parts: [{ type: 'text', text: 'log 配置' }] },
    ],
    btw: [{ question: '配置', answer: 'log' }],
  };
  assert.deepEqual(matchConversation(conv, 'log 配置'), {
    titleMatched: false, matchCount: 4, matchedMessageId: 'a', snippet: 'set log',
  });
  assert.equal(matchConversation(conv, '配置 log').snippet, '配置 日志');
  assert.equal(matchConversation(conv, '配置 成功 run.txt').snippet, '配置');
  assert.deepEqual(searchInConversation(conv, 'OK check 配置 run.txt'), [{
    messageId: 'b', role: 'assistant', field: 'tool', excerpt: 'Check log OK 成功', createdAt: null,
  }]);
  assert.equal(searchInConversation(conv, 'run.txt log')[0].field, 'attachment');
  assert.deepEqual(searchInConversation(conv, 'log', { leafId: 'c' }).map((r) => r.messageId), ['a', 'c']);
  assert.deepEqual(searchInConversation(conv, 'log', { limit: 1 }).map((r) => r.messageId), ['a']);
  assert.equal(matchConversation(conv, 'checklog'), null);
});

test('partial matches use the newest matching message, then first chunk and query order within that chunk', () => {
  const conv = {
    title: 'install',
    messages: [
      { id: 'a', parts: [{ type: 'text', text: 'build' }] },
      { id: 'b', parts: [
        { type: 'tool', summary: 'check', detail: 'Q'.repeat(60), output: 'RESULT' },
        { type: 'text', text: 'result' },
      ] },
    ],
  };
  assert.deepEqual(matchConversation(conv, 'build result check install'), {
    titleMatched: false, matchCount: 1, matchedMessageId: 'b', snippet: '…' + 'Q'.repeat(23) + ' RESULT',
  });
  assert.equal(matchConversation(conv, 'build check result install').snippet, 'check ' + 'Q'.repeat(51) + '…');
  conv.title = 'build result check install';
  assert.deepEqual(matchConversation(conv, 'build result check install'), {
    titleMatched: true, matchCount: 1, matchedMessageId: null, snippet: null,
  });
});

test('query terms respect Unicode case boundaries, repetitions and the twelve-word limit', () => {
  const conv = { messages: [{ id: 'a', parts: [
    { type: 'text', text: 'ΟΣ' }, { type: 'text', text: 'ΣΟΣ' },
    { type: 'tool', summary: 'İ', output: 'a b c d e f g h i' },
  ] }] };
  assert.equal(matchConversation(conv, 'ος σος ος i̇ a b c d e f g h not-present').snippet, 'ΟΣ');
  assert.equal(matchConversation(conv, 'οσ'), null);
  assert.equal(matchConversation(conv, 'οςσος'), null);
});

test('once a message matches, its remaining tool payloads need no scan', () => {
  const conv = { leafId: 'a', messages: [{ id: 'a', parts: [
    { type: 'text', text: 'one two' },
    { type: 'tool', get output() { assert.fail('unneeded tool output'); } },
  ] }] };
  assert.equal(matchConversation(conv, 'one two').matchCount, 1);
  assert.equal(searchInConversation(conv, 'one two').length, 1);
});
