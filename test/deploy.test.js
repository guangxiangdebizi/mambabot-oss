import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { endedByRestart } from '../scripts/running.mjs';
import { makeDirs } from './helpers.js';

test('a deploy waits only for replies that a restart would end', async () => {
  const dirs = await makeDirs();
  const dir = join(dirs.dataDir, 'conversations');
  await mkdir(dir, { recursive: true });
  const put = (id, status, live) => writeFile(join(dir, `${id}.json`), JSON.stringify({ id, messages: [{ id: `${id}-m`, status }], ...(live ? { live: { messageId: `${id}-m` } } : {}) }));
  try {
    await Promise.all([put('a', 'done'), put('b', 'running', true), put('c', 'running'), put('d', 'stopping')]);
    assert.deepEqual(endedByRestart(dirs.dataDir).sort(), ['c', 'd']);
  } finally {
    await dirs.cleanup();
  }
});
