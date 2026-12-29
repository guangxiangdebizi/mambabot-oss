import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extractConvFacts } from '../src/analytics-extract.js';
import { isLight } from '../src/conversation-light.js';
import { searchConversations } from '../src/conversation-search.js';
import { conversationSummary } from '../src/conversation-view.js';
import { collectStoreMetrics } from '../src/lifecycle.js';
import { matchConversation } from '../src/search.js';
import { ConversationStore } from '../src/store.js';
import { login, makeDirs, request, startApp } from './helpers.js';

const quiet = { info() {}, warn() {}, error() {} };
const idle = { isRunning: () => false };

/** A finished conversation: `n` turns, each with a tool that gave back `bytes` of output. */
function conversation(n = 2, { bytes = 2000, at = 0, words = 'plain', ...rest } = {}) {
  const messages = [];
  for (let i = 0; i < n; i += 1) {
    const time = new Date(Date.UTC(2026, 11, 1, 8, at, i * 2)).toISOString();
    const user = { id: randomUUID(), role: 'user', parentId: messages.at(-1)?.id || null, createdAt: time, status: 'done', parts: [{ type: 'text', text: `question ${i}` }] };
    messages.push(user, {
      id: randomUUID(), role: 'assistant', parentId: user.id, createdAt: time, finishedAt: new Date(Date.parse(time) + 900).toISOString(), status: 'done',
      provider: 'claude', modelUsed: 'claude-opus-5-6', sessionId: 's', usage: { inputTokens: 10 * (i + 1), outputTokens: 5 * (i + 1), costUsd: 0.01 * (i + 1) },
      parts: [
        { type: 'text', text: `answer ${i}` },
        { type: 'tool', id: `t${i}`, name: 'Bash', summary: 'ls', state: 'done', detail: '{"command":"ls"}', output: `${words} ${'x'.repeat(bytes)}` },
        { type: 'followup', id: randomUUID(), text: 'and then?', createdAt: time },
      ],
    });
  }
  return {
    id: randomUUID(), version: 2, title: 'A chat', createdAt: messages[0].createdAt, updatedAt: messages.at(-1).finishedAt,
    settings: { model: null, effort: null }, leafId: messages.at(-1).id, tips: {}, messages, ...rest,
  };
}

async function storeWith(convs, options = {}) {
  const dirs = await makeDirs();
  const dir = join(dirs.dataDir, 'conversations');
  await mkdir(dir, { recursive: true });
  for (const conv of convs) await writeFile(join(dir, `${conv.id}.json`), JSON.stringify(conv));
  const store = new ConversationStore(dir, { cacheBytes: 0, log: quiet, ...options });
  await store.load();
  return { dirs, dir, store, onDisk: async (id) => JSON.parse(await readFile(join(dir, `${id}.json`), 'utf8')) };
}

test('after a start every conversation is light, and says the same as the whole one where lists and statistics look', async () => {
  const convs = [conversation(3), conversation(1, { at: 5, pin: 0, projectId: 'p' })];
  const { dirs, store } = await storeWith(convs);
  try {
    assert.deepEqual(store.list().map((c) => [c.id, isLight(c)]), [[convs[1].id, true], [convs[0].id, true]], 'latest first');
    assert.ok(!JSON.stringify(store.list()).includes('xxxxx'), 'no tool output in memory');
    for (const conv of convs) {
      const light = store.items.get(conv.id);
      assert.deepEqual(extractConvFacts(light), extractConvFacts(conv));
      assert.deepEqual(conversationSummary(light, idle), conversationSummary(conv, idle));
    }
    assert.deepEqual(collectStoreMetrics(store), collectStoreMetrics({ items: new Map(convs.map((c) => [c.id, c])) }));
  } finally { await dirs.cleanup(); }
});

test('a light conversation can be neither changed nor saved over the whole one', async () => {
  const conv = conversation();
  const { dirs, store, onDisk } = await storeWith([conv]);
  try {
    const light = store.list()[0];
    assert.throws(() => { light.title = 'lost'; }, TypeError);
    assert.throws(() => { delete light.updatedAt; }, TypeError);
    assert.throws(() => store.saveNow(light), /概要/);
    assert.throws(() => store.saveNow({ ...light, title: 'copy' }), /概要/, 'a copy of it is no better');
    assert.deepEqual(await onDisk(conv.id), conv);
  } finally { await dirs.cleanup(); }
});

test('a conversation stays one object while anyone holds it, let go or not, and no change is lost', async () => {
  const [a, b] = [conversation(), conversation(2, { at: 9 })];
  const { dirs, store, onDisk } = await storeWith([a, b]);
  try {
    const held = store.get(a.id);
    assert.deepEqual(held, a);
    held.title = 'changed, not saved yet';
    store.get(b.id); // no room for two: `a` is let go
    assert.ok(isLight(store.items.get(a.id)));
    assert.equal(store.items.get(a.id).title, 'changed, not saved yet', 'the list shows it as it was when let go');
    held.title = 'changed again';
    await store.saveNow(held);
    assert.equal((await onDisk(a.id)).title, 'changed again', 'saving one that was let go works');
    assert.equal(store.list().find((c) => c.id === a.id).title, 'changed again');
    assert.equal(store.get(a.id), held, 'the same object, not a second copy');
    assert.equal(await store.peek(a.id), held);
    store.get(b.id);
    held.title = 'at shutdown';
    store.scheduleSave(held); // let go, but its holder is not done with it
    await store.flushAll();
    assert.equal((await onDisk(a.id)).title, 'at shutdown');
    assert.equal((await onDisk(a.id)).messages[1].parts[1].output, a.messages[1].parts[1].output);
  } finally { await dirs.cleanup(); }
});

test('the least recently used go first, within the size given; a running reply never does', async () => {
  const convs = Array.from({ length: 5 }, (_, i) => conversation(1, { at: i, bytes: 10_000 }));
  const { dirs, store } = await storeWith(convs, { cacheBytes: 35_000 }); // room for three
  const whole = () => convs.map((c, i) => (isLight(store.items.get(c.id)) ? null : i)).filter((i) => i !== null);
  try {
    for (const i of [0, 1, 2]) store.get(convs[i].id);
    assert.deepEqual(whole(), [0, 1, 2]);
    store.get(convs[0].id);
    store.get(convs[3].id);
    assert.deepEqual(whole(), [0, 2, 3]);
    const running = store.get(convs[0].id);
    running.messages.at(-1).status = 'running';
    for (const i of [1, 2, 3, 4]) store.get(convs[i].id);
    assert.deepEqual(whole(), [0, 3, 4]);
    running.messages.at(-1).status = 'done';
    store.scheduleSave(running);
    for (const i of [1, 2]) store.get(convs[i].id);
    assert.ok(whole().includes(0), 'kept until it is saved');
    await store.flushAll();
    for (const i of [1, 2, 3]) store.get(convs[i].id);
    assert.deepEqual(whole(), [1, 2, 3]);
  } finally { await dirs.cleanup(); }
});

test('deleting: gone from the list, the disk and for those who still hold it', async () => {
  const conv = conversation();
  const { dirs, dir, store } = await storeWith([conv, conversation(1, { at: 3 })]);
  try {
    const held = store.get(conv.id);
    await store.delete(conv.id);
    await store.saveNow(held);
    assert.equal(store.get(conv.id), null);
    assert.equal(store.list().length, 1);
    assert.equal((await readdir(dir)).length, 1, 'a late save does not bring the file back');
  } finally { await dirs.cleanup(); }
});

test('a file that cannot be read costs that conversation, not the start of the service', async () => {
  const good = conversation();
  const { dirs, dir } = await storeWith([good]);
  try {
    const bad = `${randomUUID()}.json`;
    await writeFile(join(dir, bad), '{"id":"');
    const store = new ConversationStore(dir, { log: quiet });
    await store.load();
    assert.deepEqual(store.list().map((c) => c.id), [good.id]);
    assert.deepEqual(store.broken, [bad]);
    assert.equal(await readFile(join(dir, bad), 'utf8'), '{"id":"', 'left as it is');
    await rename(join(dir, `${good.id}.json`), join(dir, 'away'));
    store.released.clear(); // as if the copy read at the start was collected
    assert.throws(() => store.get(good.id), /读不出来/);
  } finally { await dirs.cleanup(); }
});

test('search on disk finds what search in memory found', async () => {
  const convs = [
    conversation(1, { at: 1, words: 'Error: CONNECTION refused' }), conversation(1, { at: 2, words: '定时任务 没有运行' }),
    conversation(1, { at: 3, words: 'path "C:\\Users\\me" and É accent' }), conversation(1, { at: 4, title: '' }),
    conversation(1, { at: 5, title: 'Connection notes', words: '中文[42] 测试😀 中文A École ÜBER Straße Москва' }), conversation(2, { at: 6, words: 'connection REFUSED twice' }),
  ];
  const { dirs, store } = await storeWith(convs);
  try {
    store.released.clear(); // Force peek to read the files even before the first GC.
    const list = store.list();
    for (const q of [
      'connection', 'refused connection', '定时任务', '定时 任务', '中文[42] 测试😀', '42 测试 中文a',
      '中文a école über', 'straße москва', '新对话 plain', '"c:\\users', 'é', 'question 1', 'answer and', 'nowhere', '新对话', 'x.x', '   ', 'ls',
    ]) {
      const expected = new Map();
      for (const light of list) {
        const hit = matchConversation(convs.find((c) => c.id === light.id), q);
        if (hit) expected.set(light.id, hit);
      }
      assert.deepEqual(await searchConversations(store, list, q), expected, q);
    }
    assert.deepEqual([...(await searchConversations(store, list, 'connection', { want: 2 })).keys()], [convs[5].id, convs[4].id], 'the latest first');
    assert.equal((await searchConversations(store, list, 'connection', { cancelled: () => true })).size, 0);
    assert.ok(list.every((c) => isLight(store.items.get(c.id))), 'searching keeps nothing');
  } finally { await dirs.cleanup(); }
});

test('the search prefilter checks uncased words as bytes and decodes at most once per file', async () => {
  const conv = conversation(1, { words: '早报 预览 2026 ERROR FAILED École ÜBER' });
  const bytes = Buffer.from(JSON.stringify(conv));
  const decoded = [];
  const store = {
    async peek(id, wanted) {
      const raw = {
        includes: (term) => bytes.includes(term),
        latin1Slice: () => { decoded.push('latin1'); return bytes.latin1Slice(); },
        toString: (encoding) => { decoded.push(encoding); return bytes.toString(encoding); },
      };
      return wanted(raw) ? conv : null;
    },
  };
  for (const [q, count] of [['早报 预览 2026', 0], ['早报 预览 缺失', 0], ['早报 error failed', 1], ['école über', 1]]) {
    decoded.length = 0;
    const result = await searchConversations(store, [conv], q);
    assert.deepEqual(result.get(conv.id), matchConversation(conv, q) ?? undefined);
    assert.equal(decoded.length, count, q);
  }
});

test('over HTTP: list, pages of search results, opening, renaming, pin order and project removal on light conversations', async () => {
  const dirs = await makeDirs();
  const dir = join(dirs.dataDir, 'conversations');
  await mkdir(dir, { recursive: true });
  const convs = Array.from({ length: 5 }, (_, i) => conversation(1, { at: i, title: `chat ${i}`, words: i % 2 ? 'needle' : 'hay' }));
  for (const conv of convs) await writeFile(join(dir, `${conv.id}.json`), JSON.stringify(conv));
  const ctx = await startApp(dirs, { conversationCacheBytes: 0 });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = async (method, path, body) => (await request(ctx.port, method, path, { cookie, body })).json;
    const ids = (r) => r.conversations.map((c) => c.id);
    assert.deepEqual(ids(await api('GET', '/api/conversations')), convs.map((c) => c.id).reverse());
    const one = await api('GET', '/api/conversations?q=needle&limit=1');
    assert.deepEqual(ids(one), [convs[3].id]);
    assert.equal(one.conversations[0].matchCount, 1);
    const two = await api('GET', `/api/conversations?q=needle&limit=1&before=${encodeURIComponent(one.nextCursor)}`);
    assert.deepEqual([ids(two), two.nextCursor], [[convs[1].id], null]);
    const open = await api('GET', `/api/conversations/${convs[0].id}`);
    assert.match(open.conversation.messages[1].parts[1].output, /^hay x+$/);
    await api('PATCH', `/api/conversations/${convs[0].id}`, { title: 'renamed' });
    for (const c of convs) await api('PATCH', `/api/conversations/${c.id}`, { pinned: true });
    const order = [2, 0, 4, 1, 3].map((i) => convs[i].id);
    assert.deepEqual(ids(await api('PUT', '/api/conversations/order', { ids: order })), order);
    const posted = await api('POST', '/api/conversations', { message: { text: 'echo a' }, clientId: 'client-id-0123456789' });
    await ctx.app.runs.active.get(posted.conversation.id)?.donePromise;
    const where = (id) => api('GET', `/api/conversations/sent?clientId=${id}`);
    assert.deepEqual([(await where('client-id-0123456789')).conversationId, (await where('nobody')).conversationId, (await where('')).conversationId], [posted.conversation.id, null, null]);
    await ctx.app.store.flushAll();
    const saved = JSON.parse(await readFile(join(dir, `${convs[0].id}.json`), 'utf8'));
    assert.equal(saved.title, 'renamed');
    assert.deepEqual(saved.messages, convs[0].messages, 'everything the tools said is still in the file');
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('concurrent saves share only a snapshot that has not yet been taken', async (t) => {
  const { dirs, store, onDisk } = await storeWith([]);
  t.after(() => dirs.cleanup());
  const c = await store.create();
  const acks = [];
  let offset = 1;
  let captured;
  const started = new Promise((resolve) => { captured = resolve; });
  c.live = {
    mark() { captured(); return offset; },
    toJSON() { return { offset }; },
    saved(value) {
      const disk = JSON.parse(readFileSync(store.file(c.id), 'utf8'));
      acks.push([value, disk.live.offset, disk.title]);
    },
  };
  const first = store.saveNow(c);
  await started;
  const rest = [];
  for (let i = 2; i <= 33; i++) {
    offset = i;
    c.title = 'title ' + i;
    rest.push(store.saveNow(c));
  }
  await Promise.all([first, ...rest]);
  assert.deepEqual(acks, [[1, 1, ''], [33, 33, 'title 33']]);
  assert.deepEqual(await onDisk(c.id), JSON.parse(JSON.stringify(c)));
  assert.equal(store.writes.size, 0);
});

test('all callers see a failed snapshot and retry persists the newest whole conversation', async (t) => {
  const { dirs, dir, store, onDisk } = await storeWith([]);
  t.after(() => dirs.cleanup());
  const c = await store.create();
  const notices = [];
  const acks = [];
  c.live = { mark: () => c.title, saved: (mark) => acks.push(mark) };
  store.onSaving = (err) => notices.push(Boolean(err));
  await rename(dir, dir + '-held');
  await writeFile(dir, 'unwritable directory');
  c.title = 'failed';
  const failed = await Promise.allSettled([store.saveNow(c), store.saveNow(c), store.flushAll()]);
  assert.ok(failed.every((r) => r.status === 'rejected'));
  assert.equal(failed[2].reason, failed[0].reason);
  assert.deepEqual(acks, []);
  assert.equal(store.unsaved.get(c.id), c);
  await rename(dir, dir + '-file');
  await rename(dir + '-held', dir);
  c.title = 'newer';
  await store.flushAll();
  assert.equal((await onDisk(c.id)).title, 'newer');
  assert.deepEqual(acks, ['newer']);
  assert.deepEqual(notices, [true, false]);
  assert.equal(store.unsaved.size, 0);
});

test('flush waits for other writes even when a scheduled save fails immediately', async (t) => {
  const { dirs, store, onDisk } = await storeWith([]);
  t.after(() => dirs.cleanup());
  const bad = await store.create();
  const good = await store.create();
  const fault = new Error('failed to serialize');
  bad.live = { mark() { throw fault; } };
  store.scheduleSave(bad);
  good.title = 'other change';
  store.scheduleSave(good);
  await assert.rejects(store.flushAll(), (err) => err === fault);
  assert.equal(store.writes.size, 0);
  assert.equal((await onDisk(good.id)).title, good.title);
  delete bad.live;
  await store.flushAll();
});

test('flush accepts a failed write replaced by a durable save or a deletion', async (t) => {
  const { dirs, store, onDisk } = await storeWith([]);
  t.after(() => dirs.cleanup());
  for (const remove of [false, true]) {
    const c = await store.create();
    let replacement;
    c.live = { mark() {
      delete c.live;
      c.title = 'replacement';
      replacement = remove ? store.delete(c.id) : store.saveNow(c);
      throw new Error('superseded');
    } };
    const [save, flush] = await Promise.allSettled([store.saveNow(c), store.flushAll()]);
    assert.equal(save.status, 'rejected');
    assert.equal(flush.status, 'fulfilled');
    assert.equal(store.writes.size, 0);
    assert.equal(store.unsaved.size, 0);
    await replacement;
    if (remove) assert.equal(store.get(c.id), null);
    else assert.equal((await onDisk(c.id)).title, 'replacement');
  }
});
