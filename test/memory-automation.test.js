import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MemoryHub } from '../src/memory-hub.js';
import { MemoryAutomation } from '../src/memory-automation.js';
import { stage } from '../scripts/memory-stage.mjs';
import { LiveRules } from '../src/live-rules.js';
import { buildHandoffBriefWithMeta } from '../src/memory-ops.js';
import { makeDirs, startApp, request } from './helpers.js';

const base = 'https://example.invalid/v1';
test('migration: staged conflict, compact index and projection; both sources unchanged', async t => {
  const dirs = await makeDirs();
  t.after(() => dirs.cleanup());
  const native = join(dirs.root, 'native');
  const out = join(dirs.root, 'stage');
  const profile = join(dirs.root, 'profile.md');
  await mkdir(native);
  await writeFile(profile, 'My profile');
  await writeFile(join(native, 'MEMORY.md'), 'long index'.repeat(3000));
  await writeFile(join(native, 'test.md'), '# Test\nbody');
  const hub = new MemoryHub(dirs.dataDir);
  await hub.load();
  await hub.upsert({ id: 'test', title: 'another', body: 'second' });
  await hub.upsert({ id: 'added', title: 'third', body: 'content' });
  const result = await stage(dirs.dataDir, native, out, profile);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.imported, 2);
  assert.ok(result.indexBytes <= 12288 && result.lines <= 100);
  assert.equal(await readFile(join(native, 'MEMORY.md'), 'utf8'), 'long index'.repeat(3000));
  assert.equal(await readFile(profile, 'utf8'), 'My profile');
  assert.match(await readFile(join(out, 'profile-draft.md'), 'utf8'), /kernel:start/);
  await assert.rejects(stage(dirs.dataDir, native, out), { code: 'EEXIST' });
});
const settings = { base, embeddingModel: 'embed', compilerModel: 'compile', semanticSearch: true, compiler: true };
async function sample(t, fetcher) {
  const dirs = await makeDirs();
  t.after(() => dirs.cleanup());
  const hub = new MemoryHub(dirs.dataDir);
  await hub.load();
  const worker = new MemoryAutomation(hub, () => true, () => {}, { bases: base, key: '', fetcher });
  await worker.start();
  t.after(() => worker.stop());
  return { hub, worker };
}

test('native: external edit, YAML preservation, scope, revision guard and archive survive restart', async t => {
  const dirs = await makeDirs();
  t.after(() => dirs.cleanup());
  const nativeDir = join(dirs.root, 'native');
  await mkdir(nativeDir);
  const yaml = 'name: Test\r\ntype: project\r\nother:\r\n  item: "nested: 1"\r\n';
  const path = join(nativeDir, 'sample.md');
  await writeFile(path, '---\r\n' + yaml + '---\r\nfirst\r\n');
  await writeFile(join(nativeDir, 'MEMORY.md'), '# Original\n');
  const hub = new MemoryHub(dirs.dataDir, { nativeDir });
  await hub.load();
  const original = hub.get('sample');
  assert.equal(original.title, 'Test');
  assert.equal(hub.get('sample', { external: true }), null);
  const written = await hub.upsert({ id: 'sample', baseRev: original.rev, body: 'second' });
  const raw = await readFile(path, 'utf8');
  assert.ok(raw.includes(yaml));
  assert.equal(hub.refreshNative(), false);
  assert.equal(hub.get('sample').rev, written.card.rev);
  await writeFile(path, raw.replace('second', 'externally edited'));
  await assert.rejects(hub.upsert({ id: 'sample', baseRev: written.card.rev, body: 'lost update' }), { status: 409 });
  assert.equal(hub.search('externally')[0].id, 'sample');
  await hub.archive('sample');
  const again = new MemoryHub(dirs.dataDir, { nativeDir });
  await again.load();
  assert.equal(again.get('sample').status, 'archived');
  assert.equal(again.get('sample').body, 'externally edited');
  await rename(join(nativeDir, 'archive', 'sample.md'), path);
  assert.equal(again.refreshNative(), true);
  assert.equal(again.get('sample').status, 'active');
  await again.upsert({ id: 'new', title: '新卡', body: 'ok' });
  const index = await readFile(join(nativeDir, 'MEMORY.md'), 'utf8');
  assert.match(index, /^# Original/);
  assert.match(index, /new\.md/);
  assert.equal(index.split('mambabot:start').length, 2);
  assert.ok((await readFile(path, 'utf8')).includes(yaml));
});

test('embedding: scoped incremental cache, cold restart, model switch, disabled, fallback', async t => {
  const calls = [];
  const { worker, hub } = await sample(t, async (url, options) => {
    assert.equal(url, base + '/embeddings');
    const { input } = JSON.parse(options.body);
    calls.push(input);
    return Response.json({ data: input.map((s, index) => ({ index, embedding: /报销|工时/.test(s) ? [1, 0] : [0, 1] })) });
  });
  await hub.upsert({ id: 'tax', title: '发票', body: '工时账本' });
  await hub.upsert({ id: 'private', title: '私有', body: '不外发', scope: 'private' });
  await hub.upsert({ id: 'other', title: '其他', body: '日程', projectId: 'p2' });
  const q = () => hub.searchAsync('报销单据', { external: true, projectId: 'p1' });
  await q();
  assert.equal(calls.length, 0);
  await assert.rejects(worker.configure({ ...settings, base: 'http://localhost' }));
  await worker.configure(settings);
  const hits = await q();
  assert.equal(hits[0].matchType, 'semantic');
  assert.equal(hits[0].card.id, 'tax');
  assert.equal(calls[0].length, 2);
  await q();
  assert.equal(calls[1].length, 1);
  await worker.configure(settings);
  await q();
  assert.equal(calls[2].length, 1);
  await hub.upsert({ id: 'tax', body: '工时账本修订' });
  await q();
  assert.equal(calls[3].length, 2);
  await worker.configure({ ...settings, embeddingModel: 'new' });
  await q();
  assert.equal(calls[4].length, 2);
  assert.doesNotMatch(JSON.stringify(calls), /不外发|日程/);
  worker.fetcher = async () => new Response(null, { status: 500 });
  assert.equal((await hub.searchAsync('发票'))[0].matchType, 'direct');
  await worker.configure({});
  assert.equal(hub.semanticProvider, null);
  assert.equal(worker.embedding, null);
});

test('Bearer MCP does not request or return private cards and never exposes configuration', async t => {
  const dirs = await makeDirs();
  t.after(() => dirs.cleanup());
  let requestBody;
  const ctx = await startApp(dirs, { memoryAI: { bases: base, key: '', fetcher: async (_, options) => {
    requestBody = options.body;
    return Response.json({ data: JSON.parse(options.body).input.map((_, index) => ({ index, embedding: [1, 0] })) });
  } } });
  t.after(() => ctx.app.close());
  const { hub } = ctx.app.memory;
  await hub.upsert({ id: 'one', title: 'public', body: 'test' });
  await hub.upsert({ id: 'two', title: 'forbidden', body: 'exclusive', scope: 'private' });
  const { token } = await hub.createToken({ name: 'tester', write: false });
  const headers = { Authorization: 'Bearer ' + token };
  assert.equal((await request(ctx.port, 'GET', '/api/memory/automation', { headers })).status, 401);
  const { login } = await import('./helpers.js');
  const cookie = await login(ctx.port, ctx.password);
  assert.equal((await request(ctx.port, 'PUT', '/api/memory/automation', { body: settings, cookie })).status, 200);
  const search = await request(ctx.port, 'POST', '/api/memory/mcp', { headers,
    body: { method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'other' } } } });
  assert.equal(search.status, 200);
  assert.match(JSON.stringify(search.json), /semantic/);
  assert.doesNotMatch(requestBody + JSON.stringify(search.json), /forbidden|exclusive/);
});

test('semantic timeout aborts upstream and preserves lexical results; concurrent privacy change drops hits', async t => {
  let release;
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  const { hub, worker } = await sample(t, (_, opts) => new Promise((resolve, reject) => {
    started();
    release = () => resolve(Response.json({ data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [1] }] }));
    opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true });
  }));
  await worker.configure(settings);
  await hub.upsert({ id: 'one', title: 'tax', body: 'invoice' });
  const search = hub.searchAsync('invoice', { external: true });
  await waiting;
  await hub.upsert({ id: 'one', scope: 'private' });
  release();
  assert.deepEqual(await search, []);
  await hub.upsert({ id: 'two', title: 'tax', body: 'invoice' });
  const begin = performance.now();
  assert.equal((await hub.searchAsync('invoice', { external: true }))[0].matchType, 'direct');
  assert.ok(performance.now() - begin < 1500);
});

test('compiler: lint gate, no writes before approval, evidence checks, rollback and rejection', async t => {
  let calls = 0;
  const { hub, worker } = await sample(t, async (_, options) => {
    calls++;
    assert.doesNotMatch(options.body, /private-text/);
    return Response.json({ choices: [{ message: { content: '{"body":"merged [[topic]]"}' } }] });
  });
  await worker.configure(settings);
  await hub.upsert({ id: 'secret', scope: 'private', status: 'candidate', title: 'Private', body: 'private-text' });
  await worker.tick();
  assert.equal(calls, 0);
  await hub.upsert({ id: 'topic', title: 'Topic', body: 'original' });
  await hub.upsert({ id: 'event', title: 'New', body: 'addition', links: ['topic'], status: 'candidate' });
  await worker.act('scan');
  assert.equal(calls, 1);
  assert.equal(hub.get('topic').body, 'original');
  const id = worker.status().items[0].id;
  await worker.act('approve', id);
  assert.equal(hub.get('event').status, 'archived');
  assert.equal(hub.get('event').supersededBy, 'topic');
  assert.equal(hub.get('topic').body, 'merged [[topic]]');
  await worker.act('rollback', id);
  assert.equal(hub.get('topic').body, 'original');
  assert.equal(hub.get('event').status, 'candidate');
  assert.equal(hub.get('event').supersededBy, null);
  await worker.act('scan');
  const stale = worker.status().items[0].id;
  await hub.upsert({ id: 'topic', pinned: true });
  await assert.rejects(worker.act('approve', stale), { status: 409 });
  assert.equal(hub.get('event').status, 'candidate');
  await worker.act('reject', stale);
  assert.equal(worker.status().items[0].status, 'rejected');
});

test('compiler: duplicate titles are proposed once; rejection suppresses repeat cost', async t => {
  let calls = 0;
  const { hub, worker } = await sample(t, async () => {
    calls++;
    return Response.json({ choices: [{ message: { content: '{"body":"unified"}' } }] });
  });
  await worker.configure(settings);
  for (const id of ['a', 'b']) await hub.upsert({ id, title: 'Repeat', body: 'content ' + id });
  await worker.act('scan');
  assert.equal(worker.status().items[0].cards.length, 2);
  await worker.act('reject', worker.status().items[0].id);
  await worker.act('scan');
  assert.equal(calls, 1);
});

test('merged with Claude\'s own notes: searchable, but neither in the catalogue nor pushed as rules', async t => {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  const source = new MemoryHub(dirs.dataDir);
  await source.load();
  await source.upsert({ id: 'rule-one', title: '规矩一', body: '先说结论', kind: 'profile' }, {});
  const native = join(dirs.root, 'native');
  await mkdir(native);
  const old = new Date('2026-11-01T00:00:00Z');
  for (const [name, about, type] of [['diary-note', '十一月的项目流水', 'project'], ['pref-note', '验证码交给本人', 'feedback']]) {
    await writeFile(join(native, name + '.md'), `---\nname: ${name}\ndescription: "${about}"\nmetadata:\n  type: ${type}\n---\n正文 ${name}\n`);
    await utimes(join(native, name + '.md'), old, old);
  }
  await writeFile(join(native, 'MEMORY.md'), '- [Diary](diary-note.md)\n');
  const out = join(dirs.root, 'staged');
  await stage(dirs.dataDir, native, out);
  const merged = join(out, 'native');
  assert.equal((await stat(join(merged, 'diary-note.md'))).mtimeMs, old.getTime(), 'an old note does not look new');
  const index = await readFile(join(merged, 'MEMORY.md'), 'utf8');
  assert.match(index, /\[十一月的项目流水\]\(diary-note\.md\)/);
  assert.match(index, /\[规矩一\]\(rule-one\.md\)/);

  const hub = new MemoryHub(join(dirs.root, 'fresh'), { nativeDir: merged });
  await hub.load();
  assert.equal(hub.list().length, 3);
  const { text } = buildHandoffBriefWithMeta([...hub.cards.values()]);
  assert.match(text, /规矩一/);
  assert.doesNotMatch(text, /diary-note|pref-note|流水/);
  const live = new LiveRules({ hub, brief: () => '', nativeDir: merged });
  const lines = [...live.cardChanges(old.getTime() - 1, null), ...live.otherChanges(old.getTime() - 1)].join('\n');
  assert.equal(lines.match(/规矩一/g).length, 1, 'a shared card is told once');
  assert.match(lines, /验证码交给本人/);
  assert.doesNotMatch(lines, /流水/);
});
