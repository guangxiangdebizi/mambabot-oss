// Linux: node scripts/bench-conversation-reader.mjs after building the release binary.
// Fresh Node process per case, shared synthetic files (warm filesystem cache).
// RSS includes the reader, if any. 2 ms samples can miss brief peaks and count shared pages twice.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, readlinkSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isLight } from '../src/conversation-light.js';
import { searchConversations } from '../src/conversation-search.js';
import { ConversationStore } from '../src/store.js';

const files = 96;
const turns = 16;
const needle = 'finished-7284';

async function fixtures(dir) {
  const output = 'INFO workspace: inspected project files and completed checks\n'.repeat(256);
  let bytes = 0;
  for (let i = 0; i < files; i++) {
    const id = randomUUID();
    const createdAt = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
    const messages = [];
    for (let t = 0; t < turns; t++) {
      const user = { id: randomUUID(), parentId: messages.at(-1)?.id || null, role: 'user', status: 'done', createdAt,
        parts: [{ type: 'text', text: `请检查第 ${t} 项的结果` }] };
      const parts = ['Read', 'Grep', 'Bash', 'Bash'].map((name) => ({
        id: randomUUID(), type: 'tool', name, summary: `step ${t}`, state: 'done', detail: 'project files', output,
      }));
      if (t === turns - 1) parts.at(-1).output += needle;
      messages.push(user, { id: randomUUID(), parentId: user.id, role: 'assistant', status: 'done', createdAt, parts });
    }
    const data = JSON.stringify({ id, version: 2, title: `检查 ${i}`, createdAt, updatedAt: createdAt,
      messages, leafId: messages.at(-1).id, settings: {}, tips: {} });
    bytes += Buffer.byteLength(data);
    await writeFile(join(dir, `${id}.json`), data);
  }
  console.log(JSON.stringify({ files, turns, bytes, node: process.version }));
}

async function run(dir, scenario) {
  const store = new ConversationStore(dir);
  let served = 0;
  if (store.reader) {
    const read = store.reader;
    store.reader = async (...args) => {
      const result = await read(...args);
      if (result !== undefined) served++;
      return result;
    };
  }
  if (scenario !== 'load') {
    await store.load();
    store.released.clear(); // force the same disk path even if V8 kept a whole conversation alive
  }
  served = 0;
  global.gc();
  process.send('ready');
  await once(process, 'message');
  const start = performance.now();
  let hits;
  if (scenario === 'load') await store.load();
  else hits = await searchConversations(store, store.list(), scenario === 'hit' ? needle : 'missing-7284');
  process.send({ ms: performance.now() - start });

  if (process.env.AW_CONVERSATION_READER) assert.equal(served, files, 'every read must use Rust');
  assert.equal(store.items.size, files);
  assert.equal(store.broken.length, 0);
  if (hits) assert.equal(hits.size, scenario === 'hit' ? files : 0);
  for (const conv of store.list()) {
    assert.ok(isLight(conv));
    const last = conv.messages.at(-1);
    assert.equal(last.parts.at(-1).name, 'Bash');
    assert.equal(last.parts.at(-1).output, undefined);
    if (scenario !== 'hit') continue;
    const hit = hits.get(conv.id);
    assert.equal(hit.matchCount, 1);
    assert.equal(hit.matchedMessageId, last.id);
    assert.ok(hit.snippet.includes(needle));
  }
}

function rss(pid) {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  return Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0);
}

async function measure(dir, scenario, binary) {
  const child = fork(import.meta.filename, [dir, scenario], {
    execArgv: ['--expose-gc'], env: { ...process.env, AW_CONVERSATION_READER: binary },
  });
  const { pid } = child;
  let timer, startKiB, ms;
  let readerSeen = false;
  let peakKiB = 0;
  function sample() {
    let kib = 0;
    try {
      kib = rss(pid);
      const children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8');
      for (const id of children.match(/\d+/g) || []) {
        kib += rss(id);
        if (readlinkSync(`/proc/${id}/exe`) === binary) readerSeen = true;
      }
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ESRCH') throw err; // exited during the sample
    }
    peakKiB = Math.max(peakKiB, kib);
  }
  child.on('message', (msg) => {
    if (msg === 'ready') {
      startKiB = rss(pid);
      peakKiB = startKiB;
      timer = setInterval(sample, 2);
      child.send('go');
    } else {
      ms = msg.ms;
      sample();
      clearInterval(timer);
    }
  });
  try {
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
    assert.ok(Number.isFinite(ms) && peakKiB > 0);
    if (binary) assert.ok(readerSeen, `Rust reader not observed during ${scenario}`);
    console.log(JSON.stringify({ scenario, reader: binary ? 'rust' : 'node', ms, startKiB, peakKiB }));
  } finally { clearInterval(timer); }
}

if (process.send) await run(...process.argv.slice(2));
else {
  assert.equal(process.platform, 'linux');
  const binary = await realpath(process.env.AW_CONVERSATION_READER || join(import.meta.dirname, '../native/reader/target/release/mamba-reader'));
  const dir = await mkdtemp(join(tmpdir(), 'mb-reader-bench-'));
  try {
    await fixtures(dir);
    for (const scenario of ['load', 'hit', 'miss']) {
      for (const reader of ['', binary]) await measure(dir, scenario, reader);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}
