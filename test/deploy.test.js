import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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

const SERVICE_SCRIPTS = ['scripts/serve.sh', 'scripts/deploy.sh', 'scripts/rollback.sh', 'scripts/running.mjs', 'scripts/serve-preview.sh'];

test('the service scripts stay executable in git, or the deploy cannot start serve.sh', (t) => {
  let out;
  try {
    out = execFileSync('git', ['ls-files', '-s', '--', ...SERVICE_SCRIPTS], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return t.skip('not a git checkout'); }
  if (!out.trim()) return t.skip('scripts not tracked here');
  const modes = Object.fromEntries(out.trim().split('\n').map((line) => [line.split('\t')[1], line.split(' ')[0]]));
  for (const f of SERVICE_SCRIPTS) assert.equal(modes[f], '100755', `${f} must be committed as executable (git update-index --chmod=+x ${f})`);
});
