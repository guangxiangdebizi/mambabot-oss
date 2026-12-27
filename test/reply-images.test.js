import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaMcp, snapshotReplyImages } from '../src/media.js';
import { UploadStore } from '../src/uploads.js';

test('repeat images reuse only a matching saved snapshot in this chat', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'reply-images-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cfg = { dataDir: join(root, 'data'), claudeCwd: root };
  let uploads = new UploadStore(cfg);
  const source = join(root, 'chart.png');
  const conv = { messages: [] };
  const reply = async (chat = conv) => {
    const msg = { role: 'assistant', parts: [{ type: 'text', text: '![A](chart.png) ![B](./chart.png)' }] };
    chat.messages.push(msg);
    const hostFiles = { file: async () => ({ real: source, size: 3 }) };
    await snapshotReplyImages({ conv: chat, msg, cwd: root }, { hostFiles, uploads, runs: { emit() {} } });
    assert.equal(msg.media['chart.png'].id, msg.media['./chart.png'].id);
    return msg.media['chart.png'].id;
  };
  await writeFile(source, 'one');
  const first = await reply();
  uploads = new UploadStore(cfg);
  await uploads.load();
  assert.equal(await reply(), first);
  assert.equal(uploads.list().length, 1);
  assert.notEqual(await reply({ messages: [] }), first);
  await writeFile(source, 'two'); // same name and byte count
  const changed = await reply();
  assert.notEqual(changed, first);
  assert.equal(await readFile(uploads.get(first).path, 'utf8'), 'one');
  assert.equal(await readFile(uploads.get(changed).path, 'utf8'), 'two');
  await uploads.clean([changed]);
  const fresh = await reply();
  assert.notEqual(fresh, changed);
  assert.ok(uploads.cleaned(changed));
  await writeFile(uploads.get(fresh).path, 'bad');
  const replacement = await reply();
  assert.notEqual(replacement, fresh);
  await rm(source);
  assert.equal(await readFile(uploads.get(replacement).path, 'utf8'), 'two');
});

test('re-showing an unchanged local file keeps its own caption but shares the bytes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'repeat-file-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cfg = { dataDir: join(root, 'data'), claudeCwd: root };
  const uploads = new UploadStore(cfg);
  const source = join(root, 'report.html');
  const msg = { role: 'assistant', parts: [] };
  const prefix = 'x'.repeat(256 * 1024); // the change is in the last, partial block
  const media = new MediaMcp({
    cfg, uploads, conversationOf: () => ({ messages: [msg] }),
    hostFiles: { file: async () => ({ real: source, size: prefix.length + 3 }) },
    show: async (_, file) => msg.parts.push({ type: 'file', ...file }),
  });
  for (const [text, caption] of [['one', 'draft'], ['one', 'again'], ['two', 'new']]) {
    await writeFile(source, prefix + text);
    await media.showFile('demo', { path: source, caption });
  }
  assert.equal(uploads.list().length, 2);
  const [a, b, c] = msg.parts;
  assert.deepEqual(msg.parts.map(p => p.caption), ['draft', 'again', 'new']);
  assert.equal(a.attachment.id, b.attachment.id);
  assert.notEqual(a.attachment.id, c.attachment.id);
  assert.equal(await readFile(uploads.get(a.attachment.id).path, 'utf8'), prefix + 'one');
});
