import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { until } from './helpers.js';
import { changes, shareBox } from './turn-files.js';

// What a turn does to files is known after a restart of the server as well.

test('claude: a restart while a tool waits for its copy: the next server makes it and lets the tool go on', async () => {
  const box = await shareBox('claude', { 'a.txt': 'one\n', 'b.txt': 'one\n' });
  box.swap(box.ctx.app.turnFiles, 'before', () => new Promise(() => {})); // the server ends in the middle of copying
  const { id } = await box.c.start(`files ${JSON.stringify([{ edit: 'a.txt', from: 'one', to: 'two' }, { edit: 'b.txt', from: 'one', to: 'two' }])}`);
  const saved = join(box.dirs.dataDir, 'conversations', `${id}.json`);
  await until(() => box.ctx.app.store.get(id).live?.run.held.waiting.size, 'the tool waits');
  await box.restart(() => {
    assert.equal(JSON.parse(readFileSync(saved, 'utf8')).live.held.length, 1);
    assert.equal(box.text('a.txt'), 'one\n');
  });
  const { reply } = await box.over(id);
  assert.equal(box.text('a.txt'), 'two\n');
  const entry = await box.entry(id, reply.id);
  assert.deepEqual(changes(entry), { 'a.txt': 'changed', 'b.txt': 'changed' });
  await box.undo(id, reply.id);
  assert.deepEqual([box.text('a.txt'), box.text('b.txt')], ['one\n', 'one\n']);
});

test('what was copied before a restart still counts after it, and so do the commands before it', async () => {
  const box = await shareBox('claude', { 'a.txt': 'one\n', 'data.csv': '1\n' });
  const { id } = await box.c.start(`files ${JSON.stringify([
    { edit: 'a.txt', from: 'one', to: 'two' }, { run: 'make', does: [{ write: 'data.csv', text: '2\n' }] }, { wait: 1500 }, { edit: 'a.txt', from: 'two', to: 'three' },
  ])}`);
  await until(() => box.text('data.csv') === '2\n', 'the command');
  await box.restart();
  const { reply } = await box.over(id);
  const entry = await box.entry(id, reply.id);
  assert.deepEqual([changes(entry), entry.touched.list], [{ 'a.txt': 'changed' }, [{ path: 'data.csv' }]]);
  await box.undo(id, reply.id);
  assert.equal(box.text('a.txt'), 'one\n');
});

test('a server that ends with the reply leaves its files to the next one', async () => {
  const box = await shareBox('claude', { 'a.txt': 'one\n' });
  box.swap(box.ctx.app.turnFiles, 'end', () => {}); // it was gone before it could write them down
  const { id, reply } = await box.run([{ edit: 'a.txt', from: 'one', to: 'two' }, { run: 'make', does: [{ write: 'out.txt', text: 'x' }] }]);
  const lost = join(box.ctx.app.checkpoints.root, 'open', 'of-a-deleted-chat');
  mkdirSync(lost);
  writeFileSync(join(lost, 'turn.json'), JSON.stringify({ convId: 'gone', cwd: box.work, startedAt: 1, entries: [], copies: 0 }));
  await box.restart(() => assert.ok(existsSync(join(box.dirs.dataDir, 'checkpoints', 'open', reply.id))));
  const entry = await until(async () => (await box.entries(id)).length && box.entry(id, reply.id), 'the entry');
  assert.deepEqual([changes(entry), entry.touched.list], [{ 'a.txt': 'changed' }, [{ path: 'out.txt' }]]);
  await until(() => !readdirSync(join(box.dirs.dataDir, 'checkpoints', 'open')).length, 'nothing left open');
  await box.undo(id, reply.id);
  assert.equal(box.text('a.txt'), 'one\n');
});

test('an answer written again and a restart leave the snapshot of a Git folder as it was taken', async () => {
  const box = await shareBox('claude', { 'a.txt': 'one\n' });
  const git = (...args) => execFileSync('git', ['-C', box.work, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  const { id } = await box.c.start(`files ${JSON.stringify([{ edit: 'a.txt', from: 'one', to: 'two' }, { wait: 1500 }])}`);
  await until(() => box.text('a.txt') === 'two\n', 'the change');
  await until(async () => (await box.entries(id)).length, 'the snapshot');
  await box.restart();
  const first = (await box.over(id)).reply;
  writeFileSync(box.at('a.txt'), 'one again\n');
  await box.c.api('POST', `/api/conversations/${id}/regenerate`, { userMessageId: first.parentId });
  const second = await until(async () => { const m = await box.c.reply(id); return m.id !== first.id && m.status === 'done' && m; }, 'the second answer');
  const list = await until(async () => { const l = await box.entries(id); return l.length === 2 && l; }, 'both snapshots');
  assert.deepEqual(list.map((e) => [e.msgId, e.kind]), [[first.id, 'git'], [second.id, 'git']]);
  await box.undo(id, first.id);
  assert.equal(box.text('a.txt'), 'one\n');
});
