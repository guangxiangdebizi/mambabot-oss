// Run this same script from the repo root of each revision:
// node --expose-gc /path/to/scripts/bench-io.mjs
// Synthetic fixtures only. Use TMPDIR on the volume you want to measure.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!global.gc) throw new Error('Run with node --expose-gc');
const load = (path) => import(pathToFileURL(resolve(path)));
const { eachLine } = await load('src/proc.js');
const { matchConversation } = await load('src/search.js');
const { ConversationStore } = await load('src/store.js');
const { CheckpointStore } = await load('src/checkpoints.js');
const { MediaMcp } = await load('src/media.js');
const { UploadStore } = await load('src/uploads.js');
const { previewPart } = await load('src/preview.js');
const { makeZip, PNG } = await load('test/zipfix.js');
const { clip } = await load('src/codex-protocol.js');
const { StreamTranslator } = await load('src/stream.js');
const MiB = 1024 ** 2;
const report = (scenario, data) => console.log(JSON.stringify({ scenario, ...data }));
const heap = () => { global.gc(); global.gc(); return process.memoryUsage().heapUsed; };
const cpu = process.threadCpuUsage || process.cpuUsage;

function medianCpu(fn) {
  fn();
  const samples = Array.from({ length: 5 }, () => {
    const start = cpu();
    fn();
    const { user, system } = cpu(start);
    return (user + system) / 1000;
  });
  return samples.sort((a, b) => a - b)[2];
}

function lines() {
  const body = 'x'.repeat(2 * MiB) + '中文';
  const buffer = Buffer.from(body + '\n');
  const chunks = [];
  for (let at = 0; at < buffer.length; at += 8192) chunks.push(buffer.subarray(at, at + 8192));
  const ms = medianCpu(() => {
    const stream = new EventEmitter();
    let got;
    eachLine(stream, (line, bytes) => { got = { line, bytes }; });
    for (const chunk of chunks) stream.emit('data', chunk);
    assert.equal(got.bytes, buffer.length);
    assert.equal(got.line, body);
  });
  report('fragmented CLI line', { bytes: buffer.length, chunks: chunks.length, medianCpuMs: ms });
}

function held(label, n, build) {
  build(0);
  const start = heap();
  const values = Array.from({ length: n }, (_, i) => build(i));
  const heapDelta = heap() - start;
  report(label, { n, heapDelta, retainedCharacters: values.reduce((sum, s) => sum + s.length, 0) });
}

function tool(i) {
  const text = String(i) + 'x'.repeat(2 * MiB);
  const msg = { parts: [] };
  const translator = new StreamTranslator(msg, () => {});
  translator.onAssistant({ content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: {} }] });
  translator.onUser({ content: [{ type: 'tool_result', tool_use_id: 'a', content: text }] });
  return clip(text) + msg.parts[0].output;
}

function search(i) {
  const output = 'x'.repeat(15900) + ' ' + i + ' warn last words';
  const conv = { messages: [{ id: 'z', parts: [{ type: 'tool', summary: 'exec', output }] }] };
  return matchConversation(conv, 'warn').snippet;
}

const io = () => {
  try {
    const rows = readFileSync('/proc/self/io', 'utf8').trim().split('\n');
    return Object.fromEntries(rows.map((row) => row.split(': ')));
  } catch { return {}; }
};
async function measure(label, fn) {
  const start = io();
  const result = await fn();
  const end = io();
  report(label, { rchar: end.rchar - start.rchar, wchar: end.wchar - start.wchar, writeBytes: end.write_bytes - start.write_bytes });
  return result;
}

async function saves(root) {
  const store = new ConversationStore(join(root, 'conversations'));
  const c = await store.create();
  c.messages.push({ role: 'user', parts: [{ type: 'text', text: 'x'.repeat(MiB) }] });
  await measure('32 overlapping saves', () => Promise.all(Array.from({ length: 32 }, (_, i) => {
    c.title = String(i);
    return store.saveNow(c);
  })));
  assert.equal(await readFile(store.file(c.id), 'utf8'), JSON.stringify(c));
}

async function remote(root) {
  const cfg = { dataDir: root, claudeCwd: root };
  const uploads = new UploadStore(cfg);
  const msg = { role: 'assistant', machine: 'pc', parts: [] };
  const data = Buffer.alloc(2 * MiB, 42);
  const media = new MediaMcp({
    cfg, uploads, conversationOf: () => ({ messages: [msg] }),
    show: async (_, f) => msg.parts.push({ type: 'file', ...f }),
    fetchRemote: async () => {
      const box = await mkdtemp(join(root, 'download-'));
      const file = join(box, 'report.bin');
      await writeFile(file, data);
      return { host: 'pc', path: file, staged: true, size: data.length, from: { path: '/report.bin', machine: 'PC' },
        cleanup: () => rm(box, { recursive: true, force: true }) };
    },
  });
  await measure('8 remote downloads including staging', async () => {
    for (let i = 0; i < 8; i++) await media.showFile('run', { path: '/report.bin', caption: String(i) });
  });
  assert.equal(msg.parts.length, 8);
  assert.equal(new Set(msg.parts.map((p) => p.attachment.id)).size, 8);
  let bytes = 0;
  for (const u of uploads.list()) {
    bytes += (await stat(u.path)).size;
    assert.deepEqual(await readFile(u.path), data);
  }
  assert.equal(bytes, 8 * data.length);
}

async function files(root) {
  const cp = new CheckpointStore(root);
  const cwd = join(root, 'workspace');
  const file = join(cwd, 'note');
  await mkdir(cwd);
  await writeFile(file, 'old');
  // Always take a file snapshot. A TMPDIR inside a checkout must never
  // cause the benchmark to create a reference in the enclosing repository.
  await cp.init();
  await cp.append('c', await cp.captureFs({ convId: 'c', msgId: 'm', cwd }));
  await truncate(file, 32 * MiB);
  const diff = await measure('grown file diff', () => cp.diff('c', 'm'));
  assert.equal(diff.diff, 'M note');
  await writeFile(file, Buffer.alloc(32 * MiB, 42));
  const stored = await cp.blobs.add(file);
  const undo = await measure('undo with identical blob', () => cp.revert('c', 'm'));
  assert.equal((await cp.find('c', undo.undoId)).files.note.before.hash, stored.hash);
  assert.equal(await readFile(file, 'utf8'), 'old');

  const name = 'word/media/image1.png';
  await writeFile(file, makeZip({ [name]: PNG, 'word/media/other.bin': randomBytes(24 * MiB) }));
  const image = await measure('Office image with 24 MiB of unrelated bytes', () => previewPart(file, name));
  assert.deepEqual(image.data, PNG);
  assert.equal(image.type, 'image/png');
}

lines();
held('search snippets', 2000, search);
held('tool previews', 32, tool);
const root = await mkdtemp(join(tmpdir(), 'mb-bench-'));
try {
  await saves(root);
  await remote(root);
  await files(root);
} finally { await rm(root, { recursive: true, force: true }); }
