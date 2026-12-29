import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lighten } from '../src/conversation-light.js';
import { conversationReader } from '../src/conversation-reader.js';
import { searchConversations } from '../src/conversation-search.js';
import { matchConversation } from '../src/search.js';
import { ConversationStore } from '../src/store.js';

const reader = process.env.AW_CONVERSATION_READER;
const native = { skip: !reader && 'set AW_CONVERSATION_READER to test the Rust binary' };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mb-reader-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const conv = {
    id: randomUUID(), version: 2, title: '', updatedAt: '2026', extra: { a: null, score: 1.25 },
    messages: [
      { id: 'a', role: 'user', parts: [{ type: 'text', text: 'Sent' }], translation: { original: '原话' } },
      { id: 'b', role: 'assistant', status: 'done', attachments: [{ name: 'résumé.txt' }], parts: [
        { type: 'text', text: 'one' },
        { type: 'compact', trigger: 'auto', state: 'done', summary: 'ignored' },
        { type: 'tool', name: 'Read', summary: 'tried', state: 'done', detail: 'c:\\work', output: '😀 Привет\nNEEDLE' },
        { type: 'followup', text: 'two', translation: { original: '追问' } },
      ] },
    ],
    btw: [{ question: 'by the way', answer: 'needle!' }],
  };
  const file = join(dir, conv.id + '.json');
  await writeFile(file, JSON.stringify(conv));
  return { dir, conv, file };
}

test('a missing executable is disabled once and does not hide any chats', async (t) => {
  const { dir, conv } = await fixture(t);
  let warned = 0;
  const store = new ConversationStore(dir, { reader: join(dir, 'missing'), log: { warn() { warned++; } } });
  await store.load();
  store.released.clear();
  const hits = await searchConversations(store, store.list(), 'needle');
  assert.deepEqual(hits.get(conv.id), matchConversation(conv, 'needle'));
  assert.equal(warned, 1);
  assert.deepEqual(store.broken, []);
});

test('a partial, invalid or unrelated reply cannot turn into a search miss', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, conv } = await fixture(t);
  const bin = join(dir, 'bad-reader');
  for (const out of ['{', '{}\\n', '{"v":1,"id":"other","hit":null}\\n', '{"v":1,"id":"' + conv.id + '","hit":{}}\\n']) {
    await writeFile(bin, `#!/bin/sh\nread -r line\nprintf '${out}'\n`, { mode: 0o700 });
    const read = conversationReader(dir, bin, {});
    assert.equal(await read(conv.id, ['needle']), undefined);
  }
});

test('a stalled reader releases all queued requests', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, conv } = await fixture(t);
  const bin = join(dir, 'stalled-reader');
  await writeFile(bin, '#!/bin/sh\nread -r first\nread -r second\n', { mode: 0o700 });
  let warnings = 0;
  const read = conversationReader(dir, bin, { warn() { warnings++; } }, 100);
  assert.deepEqual(await Promise.all([read(conv.id), read(conv.id)]), [undefined, undefined]);
  assert.equal(warnings, 1);
});

test('a competing edit or deletion takes precedence over an outstanding disk result', async (t) => {
  const { dir, conv } = await fixture(t);
  const store = new ConversationStore(dir, { reader: '' });
  await store.load();
  store.released.clear();
  store.reader = async () => { store.get(conv.id).title = 'new'; return null; };
  assert.equal((await searchConversations(store, store.list(), 'new')).size, 1);
  store.items.set(conv.id, lighten(conv));
  store.reader = async () => { await store.delete(conv.id); return matchConversation(conv, 'needle'); };
  assert.equal((await searchConversations(store, store.list(), 'needle')).size, 0);
});

test('a file replaced by an unrelated chat cannot supply a snippet for the original', async (t) => {
  const { dir, conv, file } = await fixture(t);
  const store = new ConversationStore(dir);
  await store.load();
  store.released.clear();
  await writeFile(file, JSON.stringify({ ...conv, id: randomUUID() }));
  assert.equal((await searchConversations(store, store.list(), 'needle')).size, 0);
});

test('Rust projection equals lighten, never seeds a whole object, and preserves the source', native, async (t) => {
  const { dir, conv, file } = await fixture(t);
  const store = new ConversationStore(dir);
  await store.load();
  assert.equal(store.released.size, 0, 'no JS fallback');
  const [light] = store.list();
  assert.deepEqual(light, lighten(conv));
  assert.throws(() => store.saveNow(light), /概要/);
  assert.deepEqual(store.get(conv.id), conv);
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(conv));
});

test('Rust and JS agree on mixed queries, ordering, and concurrent searches without a second disk read', native, async (t) => {
  const { dir, conv } = await fixture(t);
  const store = new ConversationStore(dir);
  await store.load();
  store.peek = () => assert.fail('unexpected JS fallback');
  const queries = ['原话 sent', '新对话 two', 'needle', 'needle by', 'one two 追问', 'привет 😀', 'résumé', 'tried c:\\work', 'missing'];
  await Promise.all(queries.map(async (q) => {
    const hits = await searchConversations(store, store.list(), q);
    assert.deepEqual(hits.get(conv.id), matchConversation(conv, q) ?? undefined, q);
  }));
});

test('Rust declines live, legacy and corrupt files, including JSON with lone surrogates', native, async (t) => {
  const { dir, conv, file } = await fixture(t);
  const read = conversationReader(dir, reader, {});
  for (const value of [{ ...conv, live: {} }, { ...conv, version: 1 }, { ...conv, title: '\ud800' },
    { ...conv, messages: [{ status: 'stopping' }] }, { ...conv, id: randomUUID() }]) {
    await writeFile(file, JSON.stringify(value));
    assert.equal(await read(conv.id), undefined);
  }
  await writeFile(file, '{');
  assert.equal(await read(conv.id), undefined);
  await writeFile(file, JSON.stringify(conv));
  assert.equal((await read(conv.id)).id, conv.id, 'still serving valid files');
});

test('a rename during a second cold read affects resident matches in both directions', async () => {
  const cold = { id: 'slow', title: '' };
  for (const title of ['needle', 'other']) {
    const hot = { id: 'open', title };
    const store = {
      resident: (id) => id === hot.id ? hot : undefined,
      async peek(id) {
        if (id === hot.id) return hot;
        await new Promise((resolve) => setImmediate(resolve));
        hot.title = title === 'needle' ? 'other' : 'needle';
        return null;
      },
    };
    const hits = await searchConversations(store, [hot, cold], 'needle');
    assert.equal(hits.has(hot.id), hot.title === 'needle');
  }
});

test('a native response cannot override a later edit or deletion in its batch', async () => {
  const first = { id: 'first', title: 'needle' };
  for (const current of [null, { ...first, title: 'changed' }]) {
    let live;
    const store = {
      resident: (id) => id === first.id ? live : undefined,
      async reader(id) {
        if (id === first.id) return { titleMatched: true, matchCount: 1, matchedMessageId: null, snippet: null };
        await new Promise((resolve) => setImmediate(resolve));
        live = current;
        return null;
      },
      async peek() { return live; },
    };
    assert.equal((await searchConversations(store, [first, { id: 'slow' }], 'needle')).size, 0);
  }
});
