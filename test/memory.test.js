import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { login, makeDirs, request, startApp } from './helpers.js';
import { analyzeConversations } from '../src/memory-distill.js';
import { redactSecrets } from '../src/secret-values.js';

let dirs;
let ctx;
let cookie;

before(async () => {
  dirs = await makeDirs();
  ctx = await startApp(dirs);
  cookie = await login(ctx.port, ctx.password);
});

after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

const api = (method, path, body, extraHeaders = {}) => request(ctx.port, method, path, { body, cookie, headers: extraHeaders });

test('secret redaction masks API keys, bearer tokens and private keys before distillation', () => {
  const dirty = '请记住我的 openai key sk-proj-1234567890abcdefghijklmnop 和 password=supersecret123 以及 mbm_abcdef12345678901234';
  const clean = redactSecrets(dirty);
  assert.ok(!clean.includes('sk-proj-'));
  assert.ok(!clean.includes('supersecret123'));
  assert.ok(!clean.includes('mbm_abcdef'));
  assert.ok(clean.includes('[REDACTED]'));

  const now = Date.now();
  const digest = analyzeConversations([
    {
      id: 'conv-1', title: '架构讨论', updatedAt: new Date(now).toISOString(),
      settings: { provider: 'claude' },
      messages: [
        { role: 'user', text: '以后记住：所有模块必须高内聚低耦合，不要叠补丁？', createdAt: new Date(now).toISOString() },
        { role: 'user', text: '怎么把共享记忆安全同步到另一台电脑上的 Codex CLI？', createdAt: new Date(now).toISOString() },
      ],
    },
  ], { nowMs: now });
  assert.equal(digest.conversationsScanned, 1);
  assert.equal(digest.totalUserTurns, 2);
  assert.equal(digest.preferences.length, 1);
  assert.ok(digest.questions.length >= 1);
});

test('distillation distinguishes 要不要再 from a request to stop, even in the same message', () => {
  const questions = ['要不要再更换颜色方案？', '你看，要不要再调亮一点?', '要 不要再换个字体'];
  const preferences = ['不要再更换颜色方案。', '要不要再改？我喜欢浅色。', '图标还要，不要再动背景，可以吗？'];
  const { preferences: cues, questions: highlights } = analyzeConversations([{
    id: 'design', updatedAt: new Date().toISOString(),
    messages: [...questions, ...preferences].map(text => ({ role: 'user', text })),
  }]);
  assert.deepEqual(cues.map(p => p.text), preferences);
  assert.deepEqual(highlights.slice(0, questions.length).map(q => q.text), questions);
});

test('distillation counts distinct questions before limiting highlights and still counts later turns', () => {
  const updatedAt = new Date().toISOString();
  const chat = (id, texts) => ({ id, updatedAt, messages: texts.map(text => ({ role: 'user', text })) });
  const digest = analyzeConversations([
    chat('first', Array(18).fill('如何选择一种配色？')),
    chat('second', ['如何调整字体大小？', ...Array.from({ length: 20 }, (_, i) => `方案 ${i} 可行吗？`)]),
    chat('third', Array.from({ length: 11 }, (_, i) => `请记住规则 ${i}。`)),
    chat('fourth', ['怎么换个图标？']),
  ]);
  assert.equal(digest.totalUserTurns, 51);
  assert.equal(digest.providers.claude, 4);
  assert.equal(digest.questions.length, 14);
  assert.deepEqual(digest.questions.slice(0, 2).map(q => q.convId), ['first', 'second']);
  assert.equal(digest.questions[1].text, '如何调整字体大小？');
  assert.equal(digest.preferences.length, 10);
  assert.equal(digest.preferences[0].convId, 'third');
});

test('owner memory API supports CRUD, optimistic locking (409), supersession, distillation, and handoff brief', async () => {
  // Seed a real conversation so manual distillation scans actual host chats.
  const conv = await ctx.app.store.create({ provider: 'codex', model: 'gpt-5' });
  conv.title = '跨端记忆方案';
  conv.messages.push({
    id: 'm1', role: 'user', createdAt: new Date().toISOString(),
    text: '以后记住：默认用简体中文交付，先说结果再给证据；怎么让不同 CLI 厂商共享记忆？',
  });
  ctx.app.store.touch(conv);
  await ctx.app.store.saveNow(conv);

  // Create a pinned shared card + a private card
  const c1 = await api('POST', '/api/memory/cards', {
    id: 'owner-style', title: '交付风格偏好', kind: 'profile', scope: 'shared', pinned: true,
    tags: ['style', 'zh'], body: '默认用简体中文回复，结论先行。',
  });
  assert.equal(c1.status, 200);
  assert.equal(c1.json.card.version, 1);
  const rev1 = c1.json.card.rev;

  const priv = await api('POST', '/api/memory/cards', {
    id: 'host-only-note', title: '仅本机私有备忘', kind: 'shared', scope: 'private',
    body: '这条记录绝不能通过外部同步令牌泄露出去。',
  });
  assert.equal(priv.status, 200);

  // Optimistic concurrency rejects stale baseRev with 409
  const stale = await api('PATCH', '/api/memory/cards/owner-style', {
    body: '覆盖版本', baseRev: '0000000000000000000000000000000000000000000000000000000000000000',
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.conflict, true);

  // Correct baseRev succeeds and increments version
  const okUpd = await api('PATCH', '/api/memory/cards/owner-style', {
    body: '默认用简体中文回复，结论先行，附真实证据。', baseRev: rev1,
  });
  assert.equal(okUpd.status, 200);
  assert.equal(okUpd.json.card.version, 2);

  // Manual distillation creates structured distilled cards without modifying raw chat
  const dist = await api('POST', '/api/memory/distill', { force: true });
  assert.equal(dist.status, 200);
  assert.equal(dist.json.skipped, false);
  assert.ok(dist.json.written.includes('distilled-user-questions'));
  assert.ok(ctx.app.runs.memoryBrief('claude').includes('owner-style'));
  assert.ok(ctx.app.runs.memoryBrief('codex').includes('交付风格偏好'));

  // Internal TaskMcp sees memory tools & reads cards cleanly
  const [, mcpList] = await ctx.app.taskMcp.handle({
    jsonrpc: '2.0', id: 20, method: 'tools/call',
    params: { name: 'memory_list', arguments: {} },
  });
  const listed = JSON.parse(mcpList.result.content[0].text);
  assert.ok(listed.cards.some((c) => c.id === 'owner-style'));
  assert.ok(listed.cards.some((c) => c.id === 'distilled-user-questions'));

  const [, mcpDist] = await ctx.app.taskMcp.handle({
    jsonrpc: '2.0', id: 21, method: 'tools/call',
    params: { name: 'memory_distill_status', arguments: {} },
  });
  const dStat = JSON.parse(mcpDist.result.content[0].text);
  assert.equal(dStat.totalRuns, 1);
});

test('external plug-and-play Bearer MCP & decentralized sync enforce scope isolation, conflict preservation & user toggles', async () => {
  // Mint a read-write token and a read-only token
  const rwRes = await api('POST', '/api/memory/tokens', { name: 'ThinkPad-Codex', device: 'thinkpad', vendor: 'codex', write: true });
  assert.equal(rwRes.status, 201);
  const rwTok = rwRes.json.token;
  assert.ok(rwTok.startsWith('mbm_'));

  const roRes = await api('POST', '/api/memory/tokens', { name: 'Mac-Reader', device: 'mac', vendor: 'claude', write: false });
  assert.equal(roRes.status, 201);
  const roTok = roRes.json.token;

  // External HTTP requests have NO cookie and NO Origin header (true CLI/MCP client semantics)
  const ext = (method, path, body, token) => request(ctx.port, method, path, {
    body,
    headers: { Origin: null, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });

  // Unauthenticated external call rejected (401)
  assert.equal((await ext('GET', '/api/memory/sync', undefined, null)).status, 401);

  // Pull sync returns shared cards ONLY — private cards strictly isolated!
  const pull = await ext('GET', '/api/memory/sync', undefined, rwTok);
  assert.equal(pull.status, 200);
  const sharedIds = pull.json.cards.map((c) => c.id);
  assert.ok(sharedIds.includes('owner-style'));
  assert.ok(!sharedIds.includes('host-only-note'), 'private card must never leak to external peer');

  // Markdown bundle & standalone bridge script served cleanly
  const md = await ext('GET', '/api/memory/sync?format=markdown', undefined, roTok);
  assert.equal(md.status, 200);
  assert.ok(md.text.includes('交付风格偏好') && !md.text.includes('绝不能通过外部'));

  const bridge = await ext('GET', '/api/memory/bridge.mjs', undefined, roTok);
  assert.equal(bridge.status, 200);
  assert.ok(bridge.text.includes('MambaBot Plug-and-Play Decentralized Memory Bridge'));

  // External Streamable HTTP MCP endpoint works end-to-end
  const init = await ext('POST', '/api/memory/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, rwTok);
  assert.equal(init.status, 200);
  assert.equal(init.json.result.serverInfo.name, 'mambabot-memory');

  const upsert = await ext('POST', '/api/memory/mcp', {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: {
      name: 'memory_upsert',
      arguments: { id: 'thinkpad-finding', title: '跨端实验结论', kind: 'lesson', body: 'Codex CLI 通过 HTTP MCP 写入成功。' },
    },
  }, rwTok);
  assert.equal(upsert.status, 200);
  assert.equal(upsert.json.result.isError, undefined);
  const upBody = JSON.parse(upsert.json.result.content[0].text);
  assert.equal(upBody.card.provenance.device, 'thinkpad');
  assert.equal(upBody.card.provenance.provider, 'codex');

  // Read-only token cannot write over MCP or sync push
  const roWrite = await ext('POST', '/api/memory/mcp', {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'memory_upsert', arguments: { id: 'nope', title: 'nope', body: 'nope' } },
  }, roTok);
  assert.equal(roWrite.json.result.isError, true);
  assert.equal((await ext('POST', '/api/memory/sync', { cards: [] }, roTok)).status, 403);

  // Decentralized concurrent divergent push preserves local head AND creates candidate conflict card
  const divPush = await ext('POST', '/api/memory/sync', {
    device: 'thinkpad', vendor: 'codex',
    cards: [{ id: 'owner-style', title: '交付风格偏好', kind: 'profile', baseRev: 'stale-rev', body: '另一台离线电脑上的并行编辑内容。' }],
  }, rwTok);
  assert.equal(divPush.status, 200);
  assert.equal(divPush.json.conflicts.length, 1);
  assert.ok(divPush.json.conflicts[0].conflictCardId.includes('owner-style-conflict-'));

  // Owner freedom toggles: disabling remoteSync blocks external endpoints immediately
  const offRemote = await api('PUT', '/api/ui-config', { memory: { remoteSync: false } });
  assert.equal(offRemote.status, 200);
  assert.equal((await ext('GET', '/api/memory/sync', undefined, rwTok)).status, 403);

  // Disabling master memory.enabled suppresses handoff injection & MCP writes, and switching visual preset preserves choice
  await api('PUT', '/api/ui-config', { memory: { enabled: false } });
  assert.equal(ctx.app.runs.memoryBrief('claude'), '');
  const afterPreset = await api('PUT', '/api/ui-config', { preset: 'simple' });
  assert.equal(afterPreset.json.uiConfig.memory.enabled, false);

  // Re-enable & revoke token -> revoked token immediately gets 401
  await api('PUT', '/api/ui-config', { memory: { enabled: true, remoteSync: true } });
  await api('DELETE', `/api/memory/tokens/${rwRes.json.record.id}`);
  assert.equal((await ext('GET', '/api/memory/sync', undefined, rwTok)).status, 401);
});
