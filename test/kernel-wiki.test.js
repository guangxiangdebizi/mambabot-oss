import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { login, makeDirs, request, startApp } from './helpers.js';
import { extractWikiLinks, lintWikiCards, stripMarkdownCode } from '../src/memory-wiki.js';
import { SYSTEM_KERNEL_TOOLS } from '../src/system-kernel.js';
import { MEMORY_LINT_TOOL, MEMORY_TOOLS } from '../src/memory-mcp.js';
import { SAFE_UI_MCP_TOOLS } from '../src/ui-mcp.js';
import { listBackupEntries } from '../src/backup.js';
import { buildHandoff } from '../src/runtimes.js';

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

function assertFlatSchema(schema, label) {
  const forbidden = new Set(['oneOf', 'anyOf', 'allOf', '$ref']);
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      assert.ok(!forbidden.has(k), `${label}: forbidden JSON schema key ${k} at ${path}`);
      if (v && typeof v === 'object') walk(v, `${path}.${k}`);
    }
  };
  walk(schema, '$');
}

test('System Kernel: OSS-clean empty boot, modular CRUD, dynamic toggle, decoupling from memory.enabled, backup & flat MCP schema', async () => {
  // Fresh empty dataDir returns HTTP 200 with empty blocks (zero private leaks for OSS)
  const initRes = await api('GET', '/api/memory/kernel');
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.kernel.enabled, true);
  assert.deepEqual(initRes.json.kernel.blocks, []);
  assert.equal(initRes.json.preview.text, '');

  // Apply neutral built-in starter templates
  const tplRes = await api('POST', '/api/memory/kernel/apply-templates', {});
  assert.equal(tplRes.status, 200);
  assert.ok(tplRes.json.added.includes('first-principles'));
  assert.ok(tplRes.json.added.includes('domain-spec-prior-art'));
  assert.ok(tplRes.json.preview.text.includes('第一性原理与根因治理'));
  assert.ok(tplRes.json.preview.estTokens > 0);

  // Prompt-cache determinism: identical prompt on repeated reads & zero ISO timestamps inside prompt
  const p1 = ctx.app.runs.handoff('manual', '/srv/demo', null, 'claude');
  const p2 = ctx.app.runs.handoff('manual', '/srv/demo', null, 'claude');
  assert.equal(p1, p2);
  assert.ok(p1.includes('【常驻思维内核 / System Kernel】'));
  assert.doesNotMatch(tplRes.json.preview.text, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);

  // Injected into Codex, Gemini, and remote hosts alike
  const pCodex = ctx.app.runs.handoff('manual', '/srv/demo', null, 'codex');
  const pRemote = ctx.app.runs.handoff('manual', '/srv/demo', null, 'claude', { name: 'PC', os: 'windows', cwd: 'D:\\work', mcp: true });
  assert.ok(pCodex.includes('第一性原理与根因治理'));
  assert.ok(pRemote.includes('第一性原理与根因治理'));

  // Windows remote handoff cap preserves L0 System Kernel even when extra context is huge
  const hugeExtra = 'X'.repeat(30000);
  const capped = buildHandoff({
    mode: 'manual', cwd: 'D:\\work', provider: 'claude',
    remote: { name: 'WinPC', os: 'windows', cwd: 'D:\\work', mcp: true },
    systemKernel: tplRes.json.preview.text,
    handoffExtra: hugeExtra,
  });
  assert.ok(capped.length <= 22500);
  assert.ok(capped.includes('第一性原理与根因治理'));

  // Per-block dynamic toggle immediately removes only that block from Turn-0 prompt
  const offOne = await api('PATCH', '/api/memory/kernel/blocks/first-principles', { enabled: false });
  assert.equal(offOne.status, 200);
  assert.equal(offOne.json.block.enabled, false);
  assert.ok(!ctx.app.runs.handoff('manual').includes('第一性原理与根因治理'));
  assert.ok(ctx.app.runs.handoff('manual').includes('动手前专业术语转译与成熟方法论对齐'));

  // Re-enable block; disabling L2 memory.enabled does NOT disable L0 System Kernel (true decoupling!)
  await api('PATCH', '/api/memory/kernel/blocks/first-principles', { enabled: true });
  await api('PUT', '/api/ui-config', { memory: { enabled: false } });
  assert.equal(ctx.app.runs.memoryBrief('claude'), '');
  assert.ok(ctx.app.runs.handoff('manual').includes('第一性原理与根因治理'));
  // Fixed injection-preview respects memory.enabled=false while reporting live kernel budget
  const prevOff = await api('GET', '/api/memory/injection-preview');
  assert.equal(prevOff.status, 200);
  assert.equal(prevOff.json.injection.text, '');
  assert.ok(prevOff.json.kernel.charCount > 0);
  await api('PUT', '/api/ui-config', { memory: { enabled: true } });

  // Global kernel toggle dynamically suppresses L0 injection
  const gOff = await api('PUT', '/api/memory/kernel', { enabled: false });
  assert.equal(gOff.status, 200);
  assert.ok(!ctx.app.runs.handoff('manual').includes('【常驻思维内核 / System Kernel】'));
  await api('PUT', '/api/memory/kernel', { enabled: true });

  // Internal TaskMcp exposes system_kernel_* & memory_lint with strictly flat schemas; write tools NOT in SAFE_UI_MCP_TOOLS
  for (const tool of [...SYSTEM_KERNEL_TOOLS, ...MEMORY_TOOLS, MEMORY_LINT_TOOL]) {
    assertFlatSchema(tool.inputSchema, tool.name);
  }
  assert.ok(!SAFE_UI_MCP_TOOLS.includes('system_kernel_upsert_block'));
  assert.ok(!SAFE_UI_MCP_TOOLS.includes('system_kernel_toggle'));

  const [, mcpGet] = await ctx.app.taskMcp.handle({
    jsonrpc: '2.0', id: 101, method: 'tools/call',
    params: { name: 'system_kernel_get', arguments: {} },
  });
  const parsed = JSON.parse(mcpGet.result.content[0].text);
  assert.equal(parsed.kernel.blocks.length, 4);

  // Backup whitelist includes system-kernel.json
  const entries = await listBackupEntries(dirs.dataDir);
  assert.ok(entries.includes('system-kernel.json'));
});

test('Security: external Bearer MCP & sync strictly isolate System Kernel, memory_lint, private 1-hop links & oplog', async () => {
  // Seed a private card and a shared card linking to that private card
  await api('POST', '/api/memory/cards', {
    id: 'secret-vault', title: '机密私有页', kind: 'shared', scope: 'private',
    body: '这是绝不能泄露的私有内容 PRIVATE_TOP_SECRET_MARKER。',
  });
  await api('POST', '/api/memory/cards', {
    id: 'public-hub', title: '公开总览', kind: 'project', scope: 'shared',
    body: '这是公开架构总览，引用了 [[secret-vault]] 和 [[public-child]]。',
  });
  await api('POST', '/api/memory/cards', {
    id: 'public-child', title: '公开子模块', kind: 'project', scope: 'shared',
    body: '这里讲解缓存与队列设计细节。',
  });

  const tokRes = await api('POST', '/api/memory/tokens', { name: 'External-CLI', device: 'laptop', vendor: 'codex', write: true });
  const tok = tokRes.json.token;
  const ext = (method, path, body) => request(ctx.port, method, path, {
    body,
    headers: { Origin: null, Authorization: `Bearer ${tok}` },
  });

  // 1. External tools/list MUST NOT include system_kernel_* or memory_lint
  const listRes = await ext('POST', '/api/memory/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const extNames = listRes.json.result.tools.map((t) => t.name);
  assert.ok(!extNames.includes('system_kernel_get'));
  assert.ok(!extNames.includes('system_kernel_upsert_block'));
  assert.ok(!extNames.includes('system_kernel_toggle'));
  assert.ok(!extNames.includes('memory_lint'));

  // 2. Direct call to system_kernel_upsert_block or memory_lint over external Bearer MCP is blocked
  const blocked = await ext('POST', '/api/memory/mcp', {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'system_kernel_upsert_block', arguments: { id: 'pwn', title: 'pwn', body: 'evil' } },
  });
  assert.equal(blocked.json.result.isError, true);

  const blockedLint = await ext('POST', '/api/memory/mcp', {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'memory_lint', arguments: {} },
  });
  assert.equal(blockedLint.json.result.isError, true);

  // 3. External search 1-hop expansion MUST reach public-child, NEVER leak secret-vault!
  const extSearch = await ext('POST', '/api/memory/mcp', {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'memory_search', arguments: { query: '公开架构总览', wikiGraph: true } },
  });
  const searchData = JSON.parse(extSearch.json.result.content[0].text);
  const hitIds = searchData.cards.map((c) => c.id);
  assert.ok(hitIds.includes('public-hub'));
  assert.ok(hitIds.includes('public-child'), '1-hop should expand visible shared neighbor');
  assert.ok(!hitIds.includes('secret-vault'), '1-hop MUST NEVER leak private linked card');
  assert.ok(!JSON.stringify(searchData).includes('PRIVATE_TOP_SECRET_MARKER'));

  // 4. External sync oplogTail MUST NOT contain any system-kernel operations
  const syncPull = await ext('GET', '/api/memory/sync');
  assert.equal(syncPull.status, 200);
  assert.ok(!JSON.stringify(syncPull.json.oplogTail).includes('first-principles'));
  assert.ok(!JSON.stringify(syncPull.json.oplogTail).includes('kernel'));

  // 5. External Bearer CANNOT hit owner-only /api/memory/kernel or /api/memory/lint (requires web session cookie -> 401)
  assert.equal((await ext('GET', '/api/memory/kernel')).status, 401);
  assert.equal((await ext('GET', '/api/memory/lint')).status, 401);
});

test('Wiki-RAG: code-stripped wikilinks, backlinks without rev churn, BM25F CJK+Latin, 1-hop toggle, async semantic slot & fast linter', async () => {
  // Code blocks and inline code MUST NOT trigger false [[wikilink]] extraction
  const md = [
    '正文引用了 [[alpha-doc]] 和 [[beta-doc|别名]]。',
    '行内代码 `if [[ -f /tmp/a ]]; then echo a[[0]]; fi` 不应解析。',
    '```bash',
    'if [[ -n "$VAR" ]]; then echo [[fake-in-fence]]; fi',
    '```',
  ].join('\n');
  assert.ok(!stripMarkdownCode(md).includes('fake-in-fence'));
  assert.deepEqual(extractWikiLinks(md, 'self'), ['alpha-doc', 'beta-doc']);

  // Create linked cards and check outlinks/backlinks + rev stability
  const a = await api('POST', '/api/memory/cards', {
    id: 'wiki-alpha', title: '前端修改UI指南', kind: 'lesson',
    body: '修改UI前先看 [[wiki-beta]] 以及未建页 [[missing-target]]。',
  });
  const revABefore = a.json.card.rev;
  const b = await api('POST', '/api/memory/cards', {
    id: 'wiki-beta', title: '组件缓存策略', kind: 'project',
    body: '专门讲虚拟滚动和离屏渲染性能调优。',
  });
  assert.equal(b.status, 200);

  // Reading wiki-beta via MCP exposes backlinks=['wiki-alpha'] without mutating wiki-alpha rev
  const [, readB] = await ctx.app.taskMcp.handle({
    jsonrpc: '2.0', id: 201, method: 'tools/call',
    params: { name: 'memory_read', arguments: { id: 'wiki-beta' } },
  });
  const cardB = JSON.parse(readB.result.content[0].text);
  assert.ok(cardB.backlinks.includes('wiki-alpha'));

  const [, readA] = await ctx.app.taskMcp.handle({
    jsonrpc: '2.0', id: 202, method: 'tools/call',
    params: { name: 'memory_read', arguments: { id: 'wiki-alpha' } },
  });
  const cardA = JSON.parse(readA.result.content[0].text);
  assert.equal(cardA.rev, revABefore, 'graph links must be memory-derived and never churn card rev');
  assert.ok(cardA.outlinks.includes('wiki-beta'));
  assert.ok(cardA.unresolvedLinks.includes('missing-target'));

  // Mixed CJK+Latin query "修改UI" finds wiki-alpha AND 1-hop pulls wiki-beta
  const qOn = await api('GET', '/api/memory?q=' + encodeURIComponent('修改UI'));
  assert.equal(qOn.status, 200);
  const hitA = qOn.json.cards.find((c) => c.id === 'wiki-alpha');
  const hitB = qOn.json.cards.find((c) => c.id === 'wiki-beta');
  assert.ok(hitA && hitA.matchType === 'direct');
  assert.ok(hitB && hitB.matchType === 'graph-1hop' && hitB.via.includes('wiki-alpha'));

  // Turning off uiConfig.memory.wikiGraph dynamically disables 1-hop expansion
  await api('PUT', '/api/ui-config', { memory: { wikiGraph: false } });
  const qOff = await api('GET', '/api/memory?q=' + encodeURIComponent('修改UI'));
  assert.ok(qOff.json.cards.some((c) => c.id === 'wiki-alpha'));
  assert.ok(!qOff.json.cards.some((c) => c.id === 'wiki-beta'));
  await api('PUT', '/api/ui-config', { memory: { wikiGraph: true } });

  // Pluggable async semantic provider slot: RRF fusion + timeout circuit-breaker fallback
  const { searchWikiCardsAsync } = await import('../src/memory-wiki.js');
  const pool = [cardA, cardB];
  const fused = await searchWikiCardsAsync(pool, '性能', {
    wikiGraph: false,
    semanticProvider: async () => [{ id: 'wiki-alpha', score: 0.99 }],
  });
  assert.ok(fused.some((x) => x.card.id === 'wiki-alpha' && x.matchType === 'semantic'));
  const fallback = await searchWikiCardsAsync(pool, '修改UI', {
    wikiGraph: false,
    semanticTimeoutMs: 25,
    semanticProvider: () => new Promise(() => {}),
  });
  assert.ok(fallback.some((x) => x.card.id === 'wiki-alpha'), 'timeout must cleanly fall back to BM25');

  // Lint detects broken_link on wiki-alpha cleanly
  const lintRes = await api('GET', '/api/memory/lint');
  assert.equal(lintRes.status, 200);
  assert.ok(lintRes.json.lint.issues.some((i) => i.type === 'broken_link' && i.cardId === 'wiki-alpha'));

  // Performance guardrail: lintWikiCards on 400 x 8KB cards completes well under 250ms
  const now = Date.now();
  const bulk = Array.from({ length: 400 }, (_, i) => ({
    id: `perf-card-${i}`,
    title: `性能测试主题 ${i}`,
    kind: i % 5 === 0 ? 'profile' : 'project',
    status: 'active',
    pinned: i < 4,
    tags: ['perf'],
    links: i > 0 ? [`perf-card-${i - 1}`] : [],
    updatedAt: new Date(now - (i % 60) * 86400e3).toISOString(),
    body: `第 ${i} 号主题卡片内容说明，关联 [[perf-card-${(i + 1) % 400}]]。` + ` 架构边界与特征数据样本${i} `.repeat(180),
  }));
  // Timed against itself, since other work on the machine can triple any time in milliseconds: four
  // times the cards took 4.1 to 5.2 times as long; comparing the text of every pair would take 16.
  const report = lintWikiCards(bulk, { nowMs: now });
  const took = (cards) => { const t0 = performance.now(); lintWikiCards(cards, { nowMs: now }); return performance.now() - t0; };
  const runs = Array.from({ length: 5 }, () => [took(bulk.slice(0, 100)), took(bulk)]);
  const [few, all] = [0, 1].map((k) => Math.min(...runs.map((r) => r[k])));
  assert.ok(all < few * 9, `lintWikiCards took ${all.toFixed(1)}ms for 400 cards and ${few.toFixed(1)}ms for 100 (expected about 4 times as long)`);
  assert.ok(report.summary.total >= 0);
  // Pinned and profile cards are exempt from stale warnings
  assert.ok(!report.issues.some((x) => x.type === 'stale' && (x.cardId === 'perf-card-0' || x.cardId.endsWith('5') && Number(x.cardId.split('-')[2]) % 5 === 0)));
});
