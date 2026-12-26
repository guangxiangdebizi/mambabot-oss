import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from './helpers.js';
import { POSIX, changes, shareBox, turnFilesTests, wait } from './turn-files.js';

turnFilesTests('claude');

test('claude: a tool changes nothing until the copy is there, whoever uses it', async () => {
  const box = await shareBox('claude', { 'a.txt': 'one\n', 'sub.txt': 'one\n' });
  const seen = [];
  const real = box.swap(box.ctx.app.turnFiles, 'before', async (run, path, at) => {
    await wait(200);
    seen.push([path, readFileSync(path, 'utf8')]);
    return real(run, path, at);
  });
  const { id, reply } = await box.run([{ edit: 'a.txt', from: 'one', to: 'two' }, { edit: 'sub.txt', from: 'one', to: 'two', sub: true }]);
  assert.deepEqual(seen, [[box.at('a.txt'), 'one\n'], [box.at('sub.txt'), 'one\n']]);
  assert.deepEqual((await box.undo(id, reply.id)).restoredFiles, 2);
  assert.deepEqual([box.text('a.txt'), box.text('sub.txt')], ['one\n', 'one\n']);
});

test('claude: a copy that cannot be made holds up no tool, and is named as missing', async () => {
  const box = await shareBox('claude', { 'a.txt': 'one\n' });
  box.swap(box.ctx.app.turnFiles, 'waitMs', 300);
  box.swap(box.ctx.app.turnFiles, 'check', () => new Promise(() => {})); // a drive that never answers
  const outside = join(box.dirs.root, 'elsewhere.txt');
  writeFileSync(outside, 'one\n');
  await wait(20);
  const { id, reply } = await box.run([{ edit: outside, from: 'one', to: 'two' }, { edit: 'a.txt', from: 'one', to: 'two' }]);
  assert.equal(readFileSync(outside, 'utf8'), 'two\n', 'the tool ran');
  const entry = await box.entry(id, reply.id);
  assert.deepEqual(entry.missed, [{ path: outside.replace(/\\/g, '/'), why: 'failed' }]);
  assert.deepEqual(entry.files.map((f) => f.path), ['a.txt']);
});

test('a file changed again after the turn is named, and kept before it is put back', async () => {
  const box = await shareBox('claude', { 'a.txt': 'one\n', 'b.txt': 'one\n', 'c.txt': 'one\n' });
  const { id, reply } = await box.run([...['a.txt', 'b.txt', 'c.txt'].map((f) => ({ edit: f, from: 'one', to: 'two' })), { write: 'new.txt', text: 'new\n' }]);
  writeFileSync(box.at('a.txt'), 'mine\n');
  writeFileSync(box.at('b.txt'), 'one\n');
  writeFileSync(box.at('new.txt'), 'grown\n');
  const entry = await box.entry(id, reply.id);
  assert.deepEqual(Object.fromEntries(entry.files.map((f) => [f.path, f.now])), { 'a.txt': 'since', 'b.txt': 'before', 'c.txt': 'same', 'new.txt': 'since' });
  const undone = await box.undo(id, reply.id);
  assert.deepEqual([undone.restoredFiles, undone.trashed], [2, 1], 'the one that is back already is left alone');
  assert.deepEqual([box.text('a.txt'), box.text('new.txt')], ['one\n', null]);
  await box.undo(id, undone.undoId);
  assert.deepEqual([box.text('a.txt'), box.text('b.txt'), box.text('c.txt'), box.text('new.txt')], ['mine\n', 'one\n', 'two\n', 'grown\n']);
});

test('files outside the folder and behind links are covered; credentials there are not', { skip: !POSIX }, async () => {
  const box = await shareBox('claude', { 'a.txt': 'one\n' });
  const other = join(box.dirs.root, 'other');
  mkdirSync(other);
  for (const n of ['x.txt', 'y.txt']) writeFileSync(join(other, n), 'one\n');
  symlinkSync(other, box.at('link'));
  symlinkSync(join(other, 'y.txt'), box.at('y-link.txt'));
  await wait(20);
  const key = join(box.dirs.configDir, 'session.key');
  const { id, reply } = await box.run([
    { edit: join(other, 'x.txt'), from: 'one', to: 'two' }, { edit: 'link/x.txt', from: 'two', to: 'three' }, { edit: 'y-link.txt', from: 'one', to: 'two' },
    { write: join(other, 'new.txt'), text: 'new\n' }, { write: key, text: 'key\n' },
  ]);
  const entry = await box.entry(id, reply.id);
  assert.deepEqual(changes(entry), { [join(other, 'x.txt')]: 'changed', [join(other, 'y.txt')]: 'changed', [join(other, 'new.txt')]: 'created' });
  assert.deepEqual(entry.missed, [{ path: key, why: 'secret' }]);
  assert.deepEqual((await box.undo(id, reply.id)).failed, []);
  assert.deepEqual(['x.txt', 'y.txt'].map((n) => readFileSync(join(other, n), 'utf8')), ['one\n', 'one\n']);
  assert.ok(!existsSync(join(other, 'new.txt')));
  assert.equal(readdirSync(join(other, '.mambabot-trash')).length, 1);
  // A folder that has become a link since would lead somewhere else.
  const again = await box.run([{ write: 'dir/file.txt', text: '1\n' }], id);
  execFileSync('mv', [box.at('dir'), join(box.dirs.root, 'moved')]);
  symlinkSync(join(box.dirs.root, 'moved'), box.at('dir'));
  const undone = await box.undo(id, again.reply.id);
  assert.deepEqual(undone.failed, [{ path: 'dir/file.txt', why: '路径现在指向别的位置' }]);
  assert.equal(readFileSync(join(box.dirs.root, 'moved', 'file.txt'), 'utf8'), '1\n');
});

test('a snapshot made by hand stands beside the turns, and one of the old kind still works', async () => {
  const box = await shareBox('claude', { 'a.txt': 'one\n' });
  const { id, reply } = await box.run([{ edit: 'a.txt', from: 'one', to: 'two' }]);
  await box.c.api('POST', `/api/conversations/${id}/checkpoints`, {});
  writeFileSync(box.at('a.txt'), 'three\n');
  const list = await box.entries(id);
  assert.deepEqual(list.map((e) => e.kind), ['turn', 'fs']);
  assert.equal(list[0].msgId, reply.id);
  const { diff } = await box.c.api('GET', `/api/conversations/${id}/checkpoints/${list[1].msgId}/diff`);
  assert.equal(diff, 'M a.txt');
  await box.undo(id, list[1].msgId);
  assert.equal(box.text('a.txt'), 'two\n');
  await box.undo(id, reply.id);
  assert.equal(box.text('a.txt'), 'one\n');
});

test('the difference a turn made to a file can be read, also after a later turn', async () => {
  const box = await shareBox('claude', { 'a.txt': 'one\ntwo\nthree\n', 'img.bin': '\0\x01\x02' });
  const first = await box.run([{ edit: 'a.txt', from: 'two', to: 'TWO' }, { write: 'new.txt', text: 'n\n' }, { write: 'img.bin', text: '\0\x03' }]);
  const { id } = first;
  await box.run([{ edit: 'a.txt', from: 'TWO', to: '2' }], id);
  const diff = async (msgId, path) => box.c.api('GET', `/api/conversations/${id}/checkpoints/${msgId}/diff?path=${encodeURIComponent(path)}`);
  const a = await diff(first.reply.id, 'a.txt');
  assert.equal(a.diff, '@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n');
  assert.deepEqual([a.since, a.binary, a.truncated], [false, false, false]);
  assert.equal((await diff(first.reply.id, 'new.txt')).diff, '@@ -0,0 +1 @@\n+n\n');
  const bin = await diff(first.reply.id, 'img.bin');
  assert.deepEqual([bin.binary, bin.sizes], [true, [3, 2]]);
  const res = await request(box.ctx.port, 'GET', `/api/conversations/${id}/checkpoints/${first.reply.id}/diff?path=${encodeURIComponent('../data/config.json')}`, { cookie: box.c.cookie });
  assert.equal(res.status, 404, 'only what the turn changed');
});
