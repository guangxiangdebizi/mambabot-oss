import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changes, shareBox, toldAfterwardsTests, turnFilesTests } from './turn-files.js';

turnFilesTests('codex');
toldAfterwardsTests('codex');

test('codex: a file its patch had deleted before anybody looked comes back from the patch', async () => {
  const box = await shareBox('codex', { 'old.txt': 'one\nzwölf\n', 'a.txt': '1\n' });
  const { id, reply } = await box.run([{ remove: 'old.txt', late: true }, { write: 'made/new.txt', text: 'n\n', late: true }]);
  const entry = await box.entry(id, reply.id);
  assert.deepEqual([changes(entry), entry.missed], [{ 'old.txt': 'deleted', 'made/new.txt': 'created' }, undefined]);
  await box.undo(id, reply.id);
  assert.deepEqual([box.text('old.txt'), box.text('made/new.txt')], ['one\nzwölf\n', null]);
});
