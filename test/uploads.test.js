import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { Readable } from 'node:stream';
import { sharedBytes } from '../src/disk-share.js';
import { idsIn, findMentions, mentionsIn } from '../src/upload-refs.js';
import { UploadStore } from '../src/uploads.js';
import { makeDirs } from './helpers.js';

// The store of attachments itself (what is deleted, what a crash in the middle leaves), and the two
// things a clean-up goes by: which ids occur in a text, and how much space is a file's own.

async function withStore(fn) {
  const dirs = await makeDirs();
  const open = async () => { const s = new UploadStore({ dataDir: dirs.dataDir, claudeCwd: dirs.root }); await s.load(); return s; };
  const index = () => JSON.parse(readFileSync(join(dirs.dataDir, 'uploads.json'), 'utf8'));
  try { await fn({ dirs, open, index }); } finally { await dirs.cleanup(); }
}
const upload = async (store, name, text) => (await store.save(Readable.from([Buffer.from(text)]), { name, type: 'text/plain' })).item;

test('an upload can be deleted: its folder, its entry, and it says how much that was', () => withStore(async ({ open, index }) => {
  const store = await open();
  const [a, b] = [await upload(store, 'a.webm', '12345'), await upload(store, 'b.txt', '123')];
  assert.equal(await store.remove(a.id), 5);
  assert.ok(!existsSync(join(store.root, a.id)));
  assert.equal(store.get(a.id), null);
  assert.deepEqual(index().map((u) => u.id), [b.id]);
  assert.equal(await store.remove(a.id), 0, 'not there any more');
  assert.equal(await store.remove('no-such-id'), 0);
  assert.equal(readFileSync(b.path, 'utf8'), '123');
}));

test('a server that ends while it deletes an upload finishes that at the next start', () => withStore(async ({ dirs, open, index }) => {
  const store = await open();
  const [a, b] = [await upload(store, 'a.webm', '12345'), await upload(store, 'b.txt', '123')];
  writeFileSync(join(dirs.dataDir, 'uploads.json'), JSON.stringify(index().map((u) => (u.id === a.id ? { ...u, leaving: true } : u))));
  const next = await open();
  assert.deepEqual([next.get(a.id), existsSync(join(store.root, a.id))], [null, false]);
  assert.deepEqual(index().map((u) => u.id), [b.id]);
}));

/* ---------- which ids occur ---------- */

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const found = (text, wanted = [ID, OTHER]) => { const bytes = Buffer.from(text); const out = new Set(); idsIn(bytes, bytes.length, new Set(wanted), out); return [...out].sort(); };

test('an id is found wherever it stands in a text, and only a whole one', () => {
  assert.deepEqual(found(`${ID}`), [ID]);
  assert.deepEqual(found(`{"id":"${ID}","n":1}`), [ID]);
  assert.deepEqual(found(`附件在 uploads/${ID}/图.png 里，还有${OTHER}`), [ID, OTHER].sort());
  assert.deepEqual(found(`${ID}${OTHER}`), [ID, OTHER].sort(), 'one right after the other');
  assert.deepEqual(found(`abc-def0${ID}-12`), [ID], 'more digits around it');
  assert.deepEqual(found(`${ID.slice(1)} ${ID.slice(0, -1)} ${ID.toUpperCase()} ${ID.replace('-', '_')}`), []);
  assert.deepEqual(found(ID, [OTHER]), [], 'an id nobody asked about');
  // Against the plain way of looking, in texts made of the same characters.
  let seed = 3;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 300; i += 1) {
    const text = Array.from({ length: 4 }, () => ['a-0', 'deadbeef-', ID, OTHER, ID.slice(0, rnd(36)), '1'.repeat(rnd(40)), '-', '中文', 'zz'][rnd(9)]).join('');
    assert.deepEqual(found(text), [ID, OTHER].filter((x) => text.includes(x)).sort(), text);
  }
});

test('files are read in blocks, and an id across two of them is found', async () => {
  const dirs = await makeDirs();
  try {
    mkdirSync(join(dirs.root, 'a/logs'), { recursive: true });
    const BLOCK = 4 * 1024 * 1024;
    const at = (n) => `${'x'.repeat(n)}${ID}${'y'.repeat(1000)}`;
    for (const n of [0, BLOCK - 36, BLOCK - 35, BLOCK - 20, BLOCK - 1, BLOCK, 2 * BLOCK - 60]) {
      writeFileSync(join(dirs.root, 'a/t.json'), at(n));
      assert.deepEqual(mentionsIn({ places: [{ path: join(dirs.root, 'a/t.json') }], ids: [ID] }).files, [[join(dirs.root, 'a/t.json'), [ID]]], `at ${n}`);
    }
    for (const name of ['uploads.json', 'uploads.json.12ab34cd.tmp', 'logs/x.log', 'note.md', 'data.bin']) writeFileSync(join(dirs.root, 'a', name), ID);
    const look = async (more) => (await findMentions({ places: [{ path: join(dirs.root, 'a'), ...more }], ids: [ID] })).files.map(([f]) => f.slice(dirs.root.length + 3).replace(/\\/g, '/')).sort();
    assert.deepEqual(await look({ leave: ['uploads.json', 'logs'] }), ['data.bin', 'note.md', 't.json']);
    assert.deepEqual(await look({ only: '\\.md$' }), ['note.md']);
    assert.deepEqual(await look({ path: join(dirs.root, 'missing') }), []);
  } finally { await dirs.cleanup(); }
});

/* ---------- whose space it is ---------- */

test('space shared with other files is told apart, and not knowing is said', { skip: process.platform === 'win32' }, async () => {
  const dirs = await makeDirs();
  const path = process.env.PATH;
  try {
    const bin = join(dirs.root, 'bin');
    mkdirSync(bin);
    const says = (text) => { writeFileSync(join(bin, 'filefrag'), `#!/bin/sh\ncat <<'EOF'\n${text}\nEOF\nexit 1\n`); chmodSync(join(bin, 'filefrag'), 0o755); process.env.PATH = `${bin}${delimiter}${path}`; };
    says(['Filesystem type is: 58465342', 'File size of /u/a b.png is 20000 (5 blocks of 4096 bytes)', ' ext:     logical_offset:        physical_offset: length:   expected: flags:',
      '   0:        0..       2:    7973002..   7973004:      3:             shared', '   1:        3..       4:    8000000..   8000001:      2:    7973005: last,eof', '/u/a b.png: 2 extents found',
      'File size of /u/c.txt is 10 (1 block of 4096 bytes)', '   0:        0..       0:    1450991..   1450991:      1:             last,shared,eof'].join('\n'));
    assert.deepEqual([...await sharedBytes(['/u/a b.png', '/u/c.txt', '/u/gone'])], [['/u/a b.png', 3 * 4096], ['/u/c.txt', 4096]]);
    process.env.PATH = bin;
    writeFileSync(join(bin, 'filefrag'), 'not a program');
    chmodSync(join(bin, 'filefrag'), 0o644);
    assert.equal(await sharedBytes(['/u/c.txt']), null);
  } finally { process.env.PATH = path; await dirs.cleanup(); }
});

test('a copy that shares its blocks is seen as one, on a disk that can do that', async (t) => {
  const dirs = await makeDirs();
  try {
    const [a, b, alone] = ['a', 'b', 'c'].map((n) => join(dirs.root, n));
    mkdirSync(dirs.root, { recursive: true });
    writeFileSync(a, 'x'.repeat(64 * 1024));
    writeFileSync(alone, 'y'.repeat(64 * 1024));
    try { copyFileSync(a, b, constants.COPYFILE_FICLONE_FORCE); execFileSync('filefrag', ['-V'], { stdio: 'ignore' }); } catch { t.skip('no shared blocks here'); return; }
    execFileSync('sync', [a, b, alone]);
    const shared = await sharedBytes([a, b, alone]);
    assert.deepEqual([shared.get(a), shared.get(b), shared.get(alone)], [64 * 1024, 64 * 1024, 0]);
  } finally { await dirs.cleanup(); }
});
