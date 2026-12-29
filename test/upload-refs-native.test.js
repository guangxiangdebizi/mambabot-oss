import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findMentions, mentionsIn } from '../src/upload-refs.js';
import { nativeMentions } from '../src/upload-refs-native.js';

const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
const other = 'e0867728-7425-40de-944b-e07fc1f90ae7';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'aw-refs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'chat.json');
  await writeFile(path, id);
  return { root, what: { ids: [id, other], places: [{ path }] } };
}

test('a missing scanner, relative command or custom regex uses the JS scanner', async (t) => {
  const { root, what } = await fixture(t);
  const previous = process.env.AW_UPLOAD_REFS;
  t.after(() => { if (previous === undefined) delete process.env.AW_UPLOAD_REFS; else process.env.AW_UPLOAD_REFS = previous; });
  process.env.AW_UPLOAD_REFS = join(root, 'missing');
  assert.deepEqual(await findMentions(what), mentionsIn(what));
  assert.equal(await nativeMentions(what, 'relative'), null);
  const regex = { ...what, places: [{ path: root, only: '^chat\\.json$' }] };
  assert.equal(await nativeMentions(regex, process.execPath), null);
  assert.deepEqual(await findMentions(regex), mentionsIn(regex));
});

test('discard truncated, malformed and failed scans and rescan every file', { skip: process.platform === 'win32' }, async (t) => {
  const { root, what } = await fixture(t);
  const previous = process.env.AW_UPLOAD_REFS;
  t.after(() => { if (previous === undefined) delete process.env.AW_UPLOAD_REFS; else process.env.AW_UPLOAD_REFS = previous; });
  const bin = join(root, 'scanner');
  process.env.AW_UPLOAD_REFS = bin;
  const empty = { protocol: 'upload-refs/1', places: 1, files: [], unread: [] };
  for (const [reply, status] of [
    ['{"files":[', 0], [empty, 1], [{ ...empty, places: 0 }, 0],
    [{ ...empty, files: [['x', ['wrong id']]] }, 0], [{ ...empty, unread: [null] }, 0],
  ]) {
    const out = typeof reply === 'string' ? reply : JSON.stringify(reply);
    await writeFile(bin, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${out}'\nexit ${status}\n`, { mode: 0o700 });
    assert.deepEqual(await findMentions(what), mentionsIn(what));
  }
});

test('native scanner agrees with the Worker on real files, filters and mixed binary data',
  { skip: !process.env.AW_UPLOAD_REFS }, async (t) => {
    const { root, what } = await fixture(t);
    const logs = join(root, 'log');
    await mkdir(logs);
    const payload = Buffer.alloc(512 * 1024);
    payload.fill(255);
    payload.write(id + other.slice(1), 256 * 1024 - 17);
    payload.write(other + id, payload.length - 80);
    await writeFile(join(logs, '二进制.data'), payload);
    await writeFile(join(logs, 'nested.md'), id);
    await writeFile(join(root, 'uploads.json'), other);
    await writeFile(join(root, 'uploads.json.abcdef12.tmp'), id);
    await writeFile(join(root, '笔记.MD'), id + other + id);
    await writeFile(join(root, 'untouched.md'), id.toUpperCase());
    if (process.platform !== 'win32') await symlink(logs, join(root, 'link'));
    if (process.platform !== 'win32' && process.getuid() !== 0) await writeFile(join(root, 'private'), id, { mode: 0 });
    for (const place of [
      ...what.places, { path: root }, { path: root, leave: ['uploads.json', 'log'] },
      { path: root, only: '\\.md$' }, { path: join(root, 'absent') },
    ]) {
      const request = { ...what, places: [place] };
      assert.deepEqual(await nativeMentions(request), mentionsIn(request));
      assert.deepEqual(await findMentions(request), mentionsIn(request));
    }
  });

test('inaccessible directories count as unread and no nested symlink is followed',
  { skip: !process.env.AW_UPLOAD_REFS || process.platform === 'win32' || process.getuid() === 0 }, async (t) => {
    const { root, what } = await fixture(t);
    const dir = join(root, 'limited');
    await mkdir(dir, { mode: 0 });
    await symlink(what.places[0].path, join(root, 'alias'));
    const expected = mentionsIn(what);
    expected.unread.push(dir);
    try { assert.deepEqual(await nativeMentions({ ...what, places: [{ path: root }] }), expected); }
    finally { await chmod(dir, 0o700); }
  });
