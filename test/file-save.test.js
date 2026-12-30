// A save from the file panel changes the text that was changed and nothing else about the file.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, readdir, readlink, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LocalBackend } from '../src/file-ops.js';
import { applyEdit, decodeText, encodeText, readText, sameLines } from '../src/text-format.js';
import { login, makeDirs, request, startApp } from './helpers.js';

const POSIX = process.platform !== 'win32';
let dirs;
let ctx;
let cookie;
let work;
let key;

before(async () => {
  dirs = await makeDirs();
  ctx = await startApp(dirs);
  cookie = await login(ctx.port, ctx.password);
  const { project } = (await call('POST', '/api/projects', { name: '文档' })).json;
  key = project.id;
  work = project.dir;
});
after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

const call = (method, path, body) => request(ctx.port, method, path, { cookie, body });
const open = async (path) => (await call('GET', `/api/projects/${key}/file?path=${encodeURIComponent(path)}`)).json.file;
const put = (body) => call('PUT', `/api/projects/${key}/fs/file`, body);
/** Opens a file as the page does, changes its text the way a textarea gives it back, and saves. */
async function edit(path, change) {
  const file = await open(path);
  const content = change(file.text.replace(/\r\n?/g, '\n'));
  return put({ path, content, expectedMtimeMs: file.mtimeMs, expectedSize: file.size });
}
const bytes = (path) => readFile(join(work, path));

test('permissions stay with the file; a new one gets the usual ones', { skip: !POSIX }, async () => {
  for (const [name, mode] of [['run.sh', 0o755], ['private.md', 0o600], ['shared.md', 0o664]]) {
    await writeFile(join(work, name), '#!/bin/sh\necho hi\n');
    await chmod(join(work, name), mode);
    assert.equal((await edit(name, (t) => t.replace('hi', 'hello'))).status, 200);
    assert.equal((await stat(join(work, name))).mode & 0o777, mode, name);
    assert.equal(await readFile(join(work, name), 'utf8'), '#!/bin/sh\necho hello\n');
  }
  await put({ path: 'new.txt', content: 'x', createOnly: true });
  assert.equal((await stat(join(work, 'new.txt'))).mode & 0o777, 0o666 & ~process.umask());
});

test('permissions that cannot be set leave the file as it was, and nothing behind', async () => {
  await writeFile(join(work, 'keep.txt'), 'old');
  const b = new LocalBackend({ rootDir: () => work, guardedReal: async () => [] }, key);
  await b.resolve('keep.txt');
  await assert.rejects(b.writeAtomic(join(work, 'keep.txt'), Buffer.from('new'), { like: { real: join(work, 'keep.txt'), perm: 'no' } }));
  assert.equal(await readFile(join(work, 'keep.txt'), 'utf8'), 'old');
  assert.deepEqual((await readdir(work)).filter((n) => n.includes('mambabot-tmp')), []);
});

test('a file moved away meanwhile is not brought back; a copy goes only where nothing is', async () => {
  for (const text of ['提纲\n第一条\n', '']) {
    await writeFile(join(work, 'outline.md'), text);
    const file = await open('outline.md');
    await rename(join(work, 'outline.md'), join(work, 'renamed.md'));
    const mine = { path: 'outline.md', content: '提纲\n第二条\n', expectedMtimeMs: file.mtimeMs, expectedSize: file.size };
    const res = await put(mine);
    assert.equal(res.status, 409);
    assert.equal(res.json.gone, true);
    assert.ok(!(await readdir(work)).includes('outline.md'), 'the old name stays free');
    const taken = await put({ path: 'renamed.md', content: mine.content, createOnly: true });
    assert.equal(taken.status, 409);
    assert.equal(await readFile(join(work, 'renamed.md'), 'utf8'), text);
    assert.equal((await put({ path: 'copy.md', content: mine.content, createOnly: true })).status, 200);
    assert.equal(await readFile(join(work, 'copy.md'), 'utf8'), mine.content);
    for (const n of ['renamed.md', 'copy.md']) await rename(join(work, n), join(work, `was-${text.length}-${n}`));
  }
});

test('changed by somebody else: still refused, and still there', async () => {
  await writeFile(join(work, 'both.md'), 'one');
  const file = await open('both.md');
  await writeFile(join(work, 'both.md'), 'theirs, longer');
  const res = await put({ path: 'both.md', content: 'mine', expectedMtimeMs: file.mtimeMs, expectedSize: file.size });
  assert.equal(res.status, 409);
  assert.ok(!res.json.gone);
  assert.equal(await readFile(join(work, 'both.md'), 'utf8'), 'theirs, longer');
});

test('one word changes one word, whatever the encoding and the line ends', async () => {
  const text = '标题 center\r\n第二行\r\n\r\nlast center\r\n';
  for (const encoding of ['utf-8', 'utf-16le', 'utf-16be', 'gb18030']) {
    for (const bom of [false, true]) {
      const before = encodeText(text, { encoding, bom });
      await writeFile(join(work, 'win.txt'), before);
      const { format } = await open('win.txt');
      assert.deepEqual(format, { encoding, bom: encoding.startsWith('utf-16') || (bom && encoding === 'utf-8'), end: 'CRLF' });
      assert.equal((await edit('win.txt', (t) => t.replace('last center', 'last left'))).status, 200);
      assert.ok((await bytes('win.txt')).equals(encodeText(text.replace('last center', 'last left'), { encoding, bom })), `${encoding} ${bom}`);
      // The next save starts from what this one left.
      assert.equal((await edit('win.txt', (t) => `${t}尾`)).status, 200);
      assert.ok((await bytes('win.txt')).equals(encodeText(`${text.replace('last center', 'last left')}尾`, { encoding, bom })));
    }
  }
});

test('mixed line ends: untouched lines keep theirs, a changed one too, a new one follows the line before it', async () => {
  await writeFile(join(work, 'mixed.txt'), 'a\r\nb\nc\rd\r\ne');
  assert.equal((await open('mixed.txt')).format.end, 'mixed');
  assert.equal((await edit('mixed.txt', (t) => t.replace('b\n', 'B\n').replace('d\n', 'd\nnew\n'))).status, 200);
  assert.equal(await readFile(join(work, 'mixed.txt'), 'utf8'), 'a\r\nB\nc\rd\r\nnew\r\ne');
  assert.equal((await edit('mixed.txt', (t) => t.replace('a\nB\n', ''))).status, 200);
  assert.equal(await readFile(join(work, 'mixed.txt'), 'utf8'), 'c\rd\r\nnew\r\ne');
});

test('bytes that mean nothing stay where nobody touched them; a line that has them is not rewritten', async () => {
  const odd = Buffer.concat([encodeText('名称,数量\r\n', { encoding: 'gb18030' }), Buffer.from([0x81, 0xff, 0x41, 0x0d, 0x0a]), Buffer.from('x,1\r\n')]);
  await writeFile(join(work, 'odd.csv.txt'), odd);
  assert.equal((await edit('odd.csv.txt', (t) => t.replace('x,1', 'x,2'))).status, 200);
  const now = await bytes('odd.csv.txt');
  assert.equal(now.toString('latin1'), odd.toString('latin1').replace('x,1', 'x,2'));
  const res = await edit('odd.csv.txt', (t) => t.split('\n').map((l, i) => (i === 1 ? `${l}!` : l)).join('\n'));
  assert.equal(res.status, 422);
  assert.match(res.json.error, /第 2 行/);
  assert.ok((await bytes('odd.csv.txt')).equals(now));
});

test('a new file can be written like the one it is a copy of', async () => {
  const text = '中文\nabc\n';
  assert.equal((await put({ path: 'copy-gbk.bat', content: text, createOnly: true, format: { encoding: 'gb18030', end: 'CRLF' } })).status, 200);
  assert.ok((await bytes('copy-gbk.bat')).equals(encodeText('中文\r\nabc\r\n', { encoding: 'gb18030' })));
  assert.equal((await put({ path: 'plain.txt', content: text, createOnly: true, format: { encoding: 'nonsense', end: 'x' } })).status, 200);
  assert.equal(await readFile(join(work, 'plain.txt'), 'utf8'), text);
});

test('a link inside the project stays a link and its file is written; none leads out or to a secret', { skip: !POSIX }, async () => {
  await mkdir(join(work, 'docs'), { recursive: true });
  await writeFile(join(work, 'docs', 'AGENTS.md'), '规则一\n');
  await symlink(join('docs', 'AGENTS.md'), join(work, 'RULES.md'));
  assert.equal((await edit('RULES.md', (t) => `${t}规则二\n`)).status, 200);
  assert.equal(await readlink(join(work, 'RULES.md')), join('docs', 'AGENTS.md'));
  assert.equal(await readFile(join(work, 'docs', 'AGENTS.md'), 'utf8'), '规则一\n规则二\n');
  await writeFile(join(work, '.env'), 'TOKEN=x');
  await symlink('.env', join(work, 'innocent.txt'));
  assert.equal((await put({ path: 'innocent.txt', content: 'y' })).status, 403);
  assert.equal(await readFile(join(work, '.env'), 'utf8'), 'TOKEN=x');
  await symlink(join(dirs.root, 'outside.txt'), join(work, 'out.txt'));
  await writeFile(join(dirs.root, 'outside.txt'), 'theirs');
  assert.equal((await put({ path: 'out.txt', content: 'y' })).status, 403);
  assert.equal(await readFile(join(dirs.root, 'outside.txt'), 'utf8'), 'theirs');
});

test('text formats: what is read is what is written, line by line', () => {
  assert.deepEqual(readText(Buffer.from('a\r\nb')), { text: 'a\r\nb', format: { encoding: 'utf-8', bom: false, end: 'CRLF' } });
  assert.equal(readText(Buffer.from('')).format.end, 'LF');
  // Characters of two and of four bytes, one beyond the basic plane, one GBK cannot hold.
  const gbk = encodeText('中€ê😀', { encoding: 'gb18030' });
  assert.equal(gbk.toString('hex'), 'd6d0a2e3a8ba9439fc36');
  assert.equal(decodeText(gbk), '中€ê😀');
  assert.throws(() => encodeText('\ue5e5', { encoding: 'gb18030' }), /存不下/);
  assert.deepEqual(sameLines(['a', 'b', 'c', 'd'], ['a', 'x', 'c', 'y', 'd']), [0, -1, 2, -1, 3]);
  assert.deepEqual(sameLines([], ['a']), [-1]);
  const none = Buffer.alloc(0);
  assert.equal(applyEdit(none, 'x\n').toString(), 'x\n');
  // Written by something that names its line ends itself.
  assert.equal(applyEdit(Buffer.from('a\nb\n'), 'a\r\nb\r\n').toString(), 'a\r\nb\r\n');
  // Many lines gone and many changed: fast, and the rest keeps its ends.
  const lines = Array.from({ length: 6000 }, (_, i) => `line ${i}`);
  const before = Buffer.from(lines.map((l, i) => l + (i % 2 ? '\r\n' : '\n')).join(''));
  const after = applyEdit(before, `${lines.filter((_, i) => i % 50).join('\n')}\n`).toString();
  assert.equal(after, lines.map((l, i) => l + (i % 2 ? '\r\n' : '\n')).filter((_, i) => i % 50).join(''));
});

test('preserved timestamp and length do not make different bytes the same revision', async () => {
  const { utimes } = await import('node:fs/promises');
  const path = 'outline.md', file = join(work, path);
  const date = new Date();
  await writeFile(file, 'Title\n');
  await utimes(file, date, date);
  const f = await open(path);
  await writeFile(file, 'TITLE\n');
  await utimes(file, date, date);
  const res = await put({ path, content: 'Title edited\n', expectedMtimeMs: f.mtimeMs, expectedSize: f.size, expectedRevision: f.revision });
  console.log('Local status', res.status, 'external change preserved', String(await bytes(path)) === 'TITLE\n');
  assert.equal(res.status, 409);
  assert.equal(String(await bytes(path)), 'TITLE\n');
});

test('a saved text larger than the preview can be edited again in full', async () => {
  const path = 'large.txt';
  const content = 'a'.repeat(512 * 1024) + 'end';
  assert.equal((await put({ path, content, createOnly: true })).status, 200);
  assert.equal((await open(path)).truncated, true);
  const full = (await call('GET', '/api/projects/' + key + '/file?path=' + path + '&edit=1')).json.file;
  assert.equal(full.truncated, false);
  assert.equal(full.text, content);
});
