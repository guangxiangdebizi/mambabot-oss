import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { mkdir, readFile, readdir, rename, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lanes } from '../src/lanes.js';
import { Pace, SftpSession, readStream } from '../src/sftp-client.js';
import { encodeText } from '../src/text-format.js';
import { login, makeDirs, request, startApp } from './helpers.js';

const FAKE_SFTP = fileURLToPath(new URL('./fixtures/fake-sftp.mjs', import.meta.url));
const FAKE_SSH = fileURLToPath(new URL('./fixtures/fake-ssh.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (o) => Object.entries(o).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

let dirs;
let ctx;
let cookie;
let fake;
let work;
let big;
let id;

before(async () => {
  dirs = await makeDirs();
  fake = join(dirs.root, 'remote');
  work = join(fake, 'home', 'me', 'proj');
  await mkdir(join(work, 'src'), { recursive: true });
  await mkdir(join(work, '.ssh'), { recursive: true });
  await mkdir(join(work, 'AppData'), { recursive: true });
  await mkdir(join(fake, 'home', 'me', 'secret'), { recursive: true });
  await writeFile(join(fake, 'home', 'me', 'secret', 'key.txt'), 'nope');
  await symlink(join(fake, 'home', 'me', 'secret'), join(work, 'link'));
  await symlink(join(fake, 'home', 'me', 'secret', 'key.txt'), join(work, 'key-link.txt'));
  await writeFile(join(work, 'notes.md'), '# 笔记\n\n第一版\n');
  await writeFile(join(work, '.env'), 'TOKEN=x');
  big = randomBytes(6 * 1024 * 1024 + 123);
  await writeFile(join(work, 'big.bin'), big);
  await writeFile(join(dirs.root, 'ssh_config'), 'Host my-pc\nHost offline-pc\n');
  process.env.FAKE_SFTP_ROOT = fake;
  process.env.FAKE_SSH_STATE = join(dirs.root, 'ssh-state');
  process.env.FAKE_SSH_LOG = join(dirs.root, 'ssh.log');
  await mkdir(process.env.FAKE_SSH_STATE);
  ctx = await startApp(dirs, {
    sftpBin: process.execPath, sftpPrefixArgs: [FAKE_SFTP], sshBin: process.execPath, sshPrefixArgs: [FAKE_SSH],
    sshConfigPath: join(dirs.root, 'ssh_config'), remoteMaxBytes: 1024 * 1024,
  });
  cookie = await login(ctx.port, ctx.password);
  const res = await request(ctx.port, 'POST', '/api/machines', { cookie, body: { name: '我的电脑', host: 'my-pc', roots: ['/home/me/proj'] } });
  assert.equal(res.status, 201, res.text);
  id = res.json.machine.id;
  assert.equal(res.json.machine.writable, false, 'a machine starts read-only');
});
after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

const ROOT = '/home/me/proj';
const call = (method, path, body) => request(ctx.port, method, path, { cookie, body });
const fsUrl = (sub = '', o = {}) => `/api/machines/${id}/fs${sub ? `/${sub}` : ''}${Object.keys(o).length ? `?${q(o)}` : ''}`;
const save = (path, content, extra = {}) => call('PUT', fsUrl('file'), { root: ROOT, path, content, ...extra });
const preview = (path) => call('GET', `/api/machines/${id}/file?${q({ root: ROOT, path })}`);

/** GET as a stream: resolves { res, chunks } once headers are in; the caller reads or destroys. */
function open(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: ctx.port, path, headers: { Host: `127.0.0.1:${ctx.port}`, Cookie: cookie, ...headers } }, (res) => resolve({ req, res }));
    req.on('error', reject);
  });
}
const body = (res) => new Promise((resolve, reject) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => resolve(Buffer.concat(chunks)));
  res.on('error', reject);
});
const copies = () => lanes.of('my-pc').copies.size;
async function until(fn, what, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) if (await fn()) return;
  throw new Error(`timed out: ${what}`);
}

test('SFTP client: pipelined reads in order, short reads filled in, the pace grows on a fast line', async () => {
  process.env.FAKE_SFTP_MAX_READ = '10000';
  const child = spawn(process.execPath, [FAKE_SSH, '-s', '--', 'my-pc', 'sftp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  delete process.env.FAKE_SFTP_MAX_READ;
  const sess = await new SftpSession(child).init();
  assert.ok(sess.canReplace);
  const a = await sess.lstat(`${ROOT}/big.bin`);
  assert.deepEqual([a.type, a.size], ['file', big.length]);
  assert.equal(a.mtimeMs % 1000, 0);
  assert.equal((await sess.lstat(`${ROOT}/link`)).type, 'link');
  assert.equal(await sess.realpath(`${ROOT}/src/../notes.md`), `${ROOT}/notes.md`);
  const pace = new Pace(2);
  const h = await sess.open(`${ROOT}/big.bin`, 1);
  const got = await body(readStream(sess, h, 1000, 300000, { pace, own: false }));
  assert.ok(got.equals(big.subarray(1000, 300001)));
  assert.ok(pace.n > 2, `pace grew to ${pace.n}`);
  sess.end();
  await until(() => sess.closed, 'session ends');
});

test('downloads stream from the machine: whole, by range, HEAD; nothing lands in the cache', async () => {
  const raw = (o = {}) => `/api/machines/${id}/raw?${q({ root: ROOT, path: 'big.bin', ...o })}`;
  let { res } = await open(raw({ download: 1 }));
  assert.equal(res.statusCode, 200);
  assert.equal(Number(res.headers['content-length']), big.length);
  assert.match(res.headers['content-disposition'], /^attachment/);
  const tag = res.headers.etag;
  assert.ok((await body(res)).equals(big));
  ({ res } = await open(raw({ download: 1 }), { Range: 'bytes=5000000-5000099', 'If-Range': tag }));
  assert.equal(res.statusCode, 206);
  assert.equal(res.headers['content-range'], `bytes 5000000-5000099/${big.length}`);
  assert.ok((await body(res)).equals(big.subarray(5000000, 5000100)));
  // Without download=1, a file above the cache limit streams too (video plays from it).
  ({ res } = await open(raw(), { Range: `bytes=${big.length - 10}-` }));
  assert.equal(res.statusCode, 206);
  assert.ok((await body(res)).equals(big.subarray(big.length - 10)));
  res = await request(ctx.port, 'HEAD', raw({ download: 1 }), { cookie });
  assert.equal(res.status, 200);
  assert.equal(Number(res.headers['content-length']), big.length);
  const cached = await readdir(join(dirs.dataDir, 'machine-cache'));
  assert.ok(!cached.some((n) => n.endsWith('.bin')), cached.join());
  await until(() => copies() === 0, 'every session ended');
  // Small files still come from the local cache for the reader.
  res = await call('GET', `/api/machines/${id}/raw?${q({ root: ROOT, path: 'notes.md' })}`);
  assert.equal(res.text, '# 笔记\n\n第一版\n');
  assert.match(res.headers.etag, /^"[0-9a-f]{40}\.md"$/);
});

test('remote media under the cache limit: metadata and ranges do not copy the whole file', async (t) => {
  const served = join(dirs.root, 'media-served');
  process.env.FAKE_SFTP_SERVED = served;
  t.after(() => { delete process.env.FAKE_SFTP_SERVED; });
  const bytes = big.subarray(0, 512 * 1024);
  const name = 'clip.WEBM';
  await writeFile(join(work, name), bytes);
  const raw = `/api/machines/${id}/raw?${q({ root: ROOT, path: name })}`;
  const cached = async () => (await readdir(join(dirs.dataDir, 'machine-cache'))).filter(n => n.endsWith('.webm'));
  const count = async () => Number(await readFile(served, 'utf8').catch(() => '0'));
  const { file } = (await preview(name)).json;
  assert.deepEqual([file.name, file.kind, file.type, file.size], [name, 'video', 'video/webm', bytes.length]);
  assert.equal(await count(), 0, 'metadata reads no file bytes');
  const head = await request(ctx.port, 'HEAD', raw, { cookie });
  assert.equal(head.status, 200);
  const tag = head.headers.etag;
  assert.equal(await count(), 0, 'HEAD reads no file bytes');
  const unchanged = await request(ctx.port, 'GET', raw, { cookie, headers: { 'If-None-Match': tag } });
  assert.equal(unchanged.status, 304);
  const outside = await request(ctx.port, 'GET', raw, { cookie, headers: { Range: 'bytes=999999-' } });
  assert.equal(outside.status, 416);
  assert.equal(await count(), 0, 'a cache check or unsatisfiable range reads no bytes');
  const { res } = await open(raw, { Range: 'bytes=8192-12287', 'If-Range': tag });
  assert.equal(res.statusCode, 206);
  assert.equal(res.headers['content-range'], `bytes 8192-12287/${bytes.length}`);
  assert.ok((await body(res)).equals(bytes.subarray(8192, 12288)));
  assert.equal(await count(), 4096);
  assert.deepEqual(await cached(), []);
  // Another consumer can still request a complete copy. It is the same version.
  const copy = await ctx.app.machines.fetch(id, ROOT, name);
  assert.ok(bytes.equals(await readFile(copy.path)));
  assert.equal((await cached()).length, 1);
  await writeFile(served, '0');
  const warm = await open(raw, { Range: 'bytes=-32', 'If-Range': tag });
  assert.equal(warm.res.statusCode, 206);
  assert.ok((await body(warm.res)).equals(bytes.subarray(-32)));
  assert.equal(await count(), 0, 'an existing copy is reused');
  await until(() => copies() === 0, 'media transfers ended');
});

test('a stream reads ahead only as far as the browser reads, gives way to a chat, and stops when the browser leaves', async () => {
  const huge = randomBytes(40 * 1024 * 1024);
  await writeFile(join(work, 'huge.bin'), huge);
  const served = join(dirs.root, 'served');
  process.env.FAKE_SFTP_SERVED = served;
  const { req, res } = await open(`/api/machines/${id}/raw?${q({ root: ROOT, path: 'huge.bin', download: 1 })}`);
  delete process.env.FAKE_SFTP_SERVED;
  res.pause();
  await sleep(800);
  const sent = Number(await readFile(served, 'utf8').catch(() => 0));
  assert.ok(sent < 16 * 1024 * 1024, `read ${sent} bytes ahead of a browser that read nothing`);
  // A chat connecting to the same machine pauses the stream; it goes on afterwards.
  assert.equal(copies(), 1);
  const done = lanes.chat('my-pc');
  assert.ok([...lanes.of('my-pc').copies].every((c) => c.paused));
  const t = Date.now();
  assert.equal((await call('GET', '/api/machines')).status, 200);
  assert.ok(Date.now() - t < 1000, 'the app answers while a download runs');
  done();
  res.resume();
  let got = 0;
  await new Promise((resolve) => res.on('data', (c) => { got += c.length; if (got > 4 * 1024 * 1024) resolve(); }));
  req.destroy();
  await until(() => copies() === 0, 'the session ends when the browser goes away');
  const after = Number(await readFile(served, 'utf8'));
  await sleep(300);
  assert.equal(Number(await readFile(served, 'utf8')), after, 'nothing more is read');
  assert.ok(after < huge.length);
});

test('a remote folder is read-only until the owner allows writing; then the editor saves with a date+size check', async () => {
  let res = await preview('notes.md');
  assert.equal(res.status, 200, res.text);
  const { mtimeMs, size } = res.json.file;
  assert.equal(mtimeMs, Math.floor((await stat(join(work, 'notes.md'))).mtimeMs / 1000) * 1000, 'the remote date, not the cache copy');
  res = await save('notes.md', '改过了', { expectedMtimeMs: mtimeMs, expectedSize: size });
  assert.equal(res.status, 403);
  assert.match(res.json.error, /只读.*允许写入/);
  res = await call('PATCH', `/api/machines/${id}`, { writable: true });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.machines.find((m) => m.id === id).writable, true);

  res = await save('notes.md', '# 笔记\n\n第二版\n', { expectedMtimeMs: mtimeMs, expectedSize: size });
  assert.equal(res.status, 200, res.text);
  assert.equal(await readFile(join(work, 'notes.md'), 'utf8'), '# 笔记\n\n第二版\n');
  assert.equal(res.json.file.size, Buffer.byteLength('# 笔记\n\n第二版\n'));
  assert.ok(!(await readdir(work)).some((n) => /mambabot-.*\.tmp/.test(n)), 'no temporary file is left');
  // The reader sees the new text right away, even after a rewrite in the same second at the same size.
  res = await preview('notes.md');
  assert.equal(res.json.file.text, '# 笔记\n\n第二版\n');
  res = await save('notes.md', '# 笔记\n\n第三版\n', { expectedMtimeMs: res.json.file.mtimeMs, expectedSize: res.json.file.size });
  assert.equal(res.status, 200, res.text);
  res = await preview('notes.md');
  assert.equal(res.json.file.text, '# 笔记\n\n第三版\n');
  const fresh = res.json.file;
  assert.ok(fresh.revision);
  const notes = join(work, 'notes.md');
  await writeFile(notes, '# 笔记\n\n第四版\n');
  await utimes(notes, new Date(fresh.mtimeMs), new Date(fresh.mtimeMs));
  res = await save('notes.md', '覆盖', { expectedMtimeMs: fresh.mtimeMs, expectedSize: fresh.size, expectedRevision: fresh.revision });
  assert.equal(res.status, 409, 'same size, same second, different contents');
  assert.equal(await readFile(notes, 'utf8'), '# 笔记\n\n第四版\n');

  // Someone else changed the file meanwhile: by date, or (same second) by size.
  await writeFile(join(work, 'notes.md'), 'AI 改的');
  const later = new Date(fresh.mtimeMs + 5000);
  await utimes(join(work, 'notes.md'), later, later);
  res = await save('notes.md', '覆盖', { expectedMtimeMs: fresh.mtimeMs, expectedSize: fresh.size });
  assert.equal(res.status, 409);
  assert.match(res.json.error, /修改/);
  const now = (await stat(join(work, 'notes.md'))).mtimeMs;
  res = await save('notes.md', '覆盖', { expectedMtimeMs: Math.floor(now / 1000) * 1000, expectedSize: fresh.size });
  assert.equal(res.status, 409, 'same date, other size');
  assert.equal(await readFile(join(work, 'notes.md'), 'utf8'), 'AI 改的');

  // Written the way it was: here GBK with Windows line ends. Not written at all once it is gone.
  const gbk = encodeText('名称\r\n第一条\r\n', { encoding: 'gb18030' });
  await writeFile(join(work, 'win.txt'), gbk);
  const win = (await preview('win.txt')).json.file;
  assert.deepEqual([win.text, win.format.encoding, win.format.end], ['名称\r\n第一条\r\n', 'gb18030', 'CRLF']);
  res = await save('win.txt', '名称\n第二条\n', { expectedMtimeMs: win.mtimeMs, expectedSize: win.size });
  assert.equal(res.status, 200, res.text);
  assert.ok((await readFile(join(work, 'win.txt'))).equals(encodeText('名称\r\n第二条\r\n', { encoding: 'gb18030' })));
  await rename(join(work, 'win.txt'), join(work, 'moved.txt'));
  res = await save('win.txt', '第三条', { expectedMtimeMs: res.json.file.mtimeMs, expectedSize: res.json.file.size });
  assert.deepEqual([res.status, res.json.gone], [409, true]);
  assert.ok(!(await readdir(work)).includes('win.txt'));

  // A larger text file fits through the editor's save (up to the 2 MB limit), not beyond.
  res = await save('long.txt', '长'.repeat(300000));
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.file.size, 900000);
  assert.equal((await save('too-long.txt', 'x'.repeat(2 * 1024 * 1024 + 1))).status, 413);

  // New file (folders made on the way), create-only, mkdir, rename, trash, upload.
  res = await save('docs/new/a.txt', 'hello', { createOnly: true });
  assert.equal(res.status, 200, res.text);
  assert.equal(await readFile(join(work, 'docs', 'new', 'a.txt'), 'utf8'), 'hello');
  assert.equal((await save('docs/new/a.txt', 'x', { createOnly: true })).status, 409);
  assert.equal((await call('POST', fsUrl('mkdir'), { root: ROOT, path: 'docs/empty' })).status, 201);
  assert.equal((await call('POST', fsUrl('mkdir'), { root: ROOT, path: 'docs/empty' })).status, 409);
  res = await call('PATCH', fsUrl('move'), { root: ROOT, from: 'docs/new/a.txt', to: 'docs/b.txt' });
  assert.equal(res.status, 200, res.text);
  assert.equal(await readFile(join(work, 'docs', 'b.txt'), 'utf8'), 'hello');
  assert.equal((await call('PATCH', fsUrl('move'), { root: ROOT, from: 'docs', to: 'docs/inner' })).status, 400);
  res = await call('DELETE', fsUrl('', { root: ROOT, path: 'docs/b.txt' }));
  assert.equal(res.status, 200, res.text);
  assert.match(res.json.trashedTo, /^\.mambabot-trash\/.*-b\.txt$/);
  assert.equal((await readdir(join(work, '.mambabot-trash'))).length, 1);
  res = await fetch(`${ctx.origin}${fsUrl('upload', { root: ROOT, dir: 'src', name: 'up.bin' })}`, {
    method: 'POST', headers: { Cookie: cookie, Origin: ctx.origin, 'Content-Type': 'application/octet-stream' }, body: big.subarray(0, 300000),
  });
  assert.equal(res.status, 201, await res.text());
  assert.ok((await readFile(join(work, 'src', 'up.bin'))).equals(big.subarray(0, 300000)));

  // A server without posix-rename: the old file is set aside, the new one moved in.
  process.env.FAKE_SFTP_NO_POSIX_RENAME = '1';
  try {
    const cur = (await preview('notes.md')).json.file;
    res = await save('notes.md', '无 posix-rename 也能保存', { expectedMtimeMs: cur.mtimeMs, expectedSize: cur.size });
    assert.equal(res.status, 200, res.text);
    assert.equal(await readFile(join(work, 'notes.md'), 'utf8'), '无 posix-rename 也能保存');
    assert.deepEqual((await readdir(work)).filter((n) => /mambabot-.*\.(tmp|old)/.test(n)), []);
  } finally {
    delete process.env.FAKE_SFTP_NO_POSIX_RENAME;
  }
});

test('credential files, hidden folders, symlinks and escapes are refused, read or write', async () => {
  await call('PATCH', `/api/machines/${id}`, { writable: true });
  const refused = [
    '.env', '.env.local', 'src/.env', '.ssh/config', 'id_rsa', 'id_ed25519.pub', 'server.pem', 'keys/a.key', 'AppData/x.txt', '.git/config',
    'login.keychain', '.env::$DATA', '.env.', 'notes.md:stream', '../secret/key.txt', 'src/../../secret/key.txt', 'link/key.txt', 'key-link.txt',
    '.mambabot-trash/x.txt', 'NTUSER.DAT',
  ];
  for (const path of refused) {
    const res = await save(path, 'x');
    assert.ok([400, 403].includes(res.status), `${path}: ${res.status} ${res.text}`);
  }
  for (const path of ['.env', '.env::$DATA', '.env.', 'link/key.txt', 'key-link.txt', '../secret/key.txt', '.ssh/config']) {
    const res = await preview(path);
    assert.ok([400, 403].includes(res.status), `read ${path}: ${res.status}`);
    const r2 = await call('GET', `/api/machines/${id}/raw?${q({ root: ROOT, path, download: 1 })}`);
    assert.ok([400, 403].includes(r2.status), `download ${path}: ${r2.status}`);
  }
  for (const [from, to] of [['notes.md', '../moved.md'], ['notes.md', '.env'], ['notes.md', 'link/x.md'], ['key-link.txt', 'x.txt']]) {
    const res = await call('PATCH', fsUrl('move'), { root: ROOT, from, to });
    assert.ok([400, 403].includes(res.status), `move ${from} -> ${to}: ${res.status}`);
  }
  assert.equal((await call('DELETE', fsUrl('', { root: ROOT, path: 'link' }))).status, 403);
  assert.equal((await call('DELETE', fsUrl('', { root: ROOT, path: '.ssh' }))).status, 403);
  assert.equal((await call('POST', fsUrl('mkdir'), { root: ROOT, path: 'link/sub' })).status, 403);
  // Another root, or a folder outside every allowed root, cannot be written either.
  assert.equal((await call('PUT', fsUrl('file'), { root: '/home/me', path: 'x.txt', content: 'x' })).status, 403);
  assert.equal((await call('PUT', fsUrl('file'), { root: '/home/me/proj/link', path: 'x.txt', content: 'x' })).status, 403);
  assert.equal(await readFile(join(fake, 'home', 'me', 'secret', 'key.txt'), 'utf8'), 'nope');
  assert.equal(await readFile(join(work, '.env'), 'utf8'), 'TOKEN=x');
  assert.deepEqual(await readdir(join(work, '.ssh')), []);
});

test('Windows: junctions (which realpath and lstat do not show) and stream or short names are refused', async () => {
  const win = join(fake, 'C:', 'proj');
  await mkdir(join(win, 'src'), { recursive: true });
  await mkdir(join(fake, 'C:', 'outside'), { recursive: true });
  await writeFile(join(fake, 'C:', 'outside', 'secret.txt'), 'outside');
  await writeFile(join(win, 'notes.txt'), 'win');
  await writeFile(join(win, '.env'), 'TOKEN=x');
  await symlink(join(fake, 'C:', 'outside'), join(win, 'link'));
  let res = await call('POST', '/api/machines', { name: 'Win', host: 'my-pc', roots: ['C:\\proj'], writable: true });
  assert.equal(res.status, 201, res.text);
  const wid = res.json.machine.id;
  process.env.FAKE_SFTP_WINDOWS = '1';
  try {
    const put = (path, root = 'C:\\proj') => call('PUT', `/api/machines/${wid}/fs/file`, { root, path, content: 'x' });
    const read = (path, root = 'C:\\proj') => call('GET', `/api/machines/${wid}/file?${q({ root, path })}`);
    assert.equal((await read('notes.txt')).json?.file?.text, 'win');
    for (const path of ['link/secret.txt', 'link/new.txt', 'src/../link/secret.txt', '.env::$DATA', '.env.', '.env ', 'NOTES~1.TXT', 'link']) {
      assert.ok([400, 403].includes((await put(path)).status), `write ${path}`);
    }
    for (const path of ['link/secret.txt', '.env::$DATA', 'notes.txt:x']) assert.ok([400, 403].includes((await read(path)).status), `read ${path}`);
    assert.equal((await read('secret.txt', 'C:\\proj\\link')).status, 403, 'a junction as the browsed folder');
    assert.equal((await put('x.txt', 'C:\\proj\\link')).status, 403);
    assert.equal((await call('POST', `/api/machines/${wid}/fs/mkdir`, { root: 'C:\\proj', path: 'link/sub' })).status, 403);
    res = await put('src/ok.txt');
    assert.equal(res.status, 200, res.text);
    assert.equal(await readFile(join(win, 'src', 'ok.txt'), 'utf8'), 'x');
    assert.equal(await readFile(join(fake, 'C:', 'outside', 'secret.txt'), 'utf8'), 'outside');
    assert.deepEqual(await readdir(join(fake, 'C:', 'outside')), ['secret.txt']);
  } finally {
    delete process.env.FAKE_SFTP_WINDOWS;
  }
});

test('an offline machine says so when writing', async () => {
  const res = await call('POST', '/api/machines', { name: '关机的电脑', host: 'offline-pc', roots: ['D:\\Projects'], writable: true });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.machine.writable, true);
  const r = await call('PUT', `/api/machines/${res.json.machine.id}/fs/file`, { root: 'D:\\Projects', path: 'a.txt', content: 'x' });
  assert.equal(r.status, 503);
  assert.equal(r.json.offline, true);
});

test('same-second remote updates of equal length must survive stale saves', async () => {
  await call('PATCH', '/api/machines/' + id, { writable: true });
  const name = 'outline.md', path = join(work, name);
  const date = new Date(Math.floor(Date.now() / 1000) * 1000);
  await writeFile(path, 'Title\n');
  await utimes(path, date, date);
  const f = (await preview(name)).json.file;
  assert.equal(f.text, 'Title\n');
  await writeFile(path, 'TITLE\n');
  await utimes(path, date, date);
  const res = await save(name, 'Title edited\n', { expectedMtimeMs: f.mtimeMs, expectedSize: f.size, expectedRevision: f.revision });
  console.log('SFTP status', res.status, 'external change preserved', (await readFile(path, 'utf8')) === 'TITLE\n');
  assert.equal(res.status, 409);
  assert.equal(await readFile(path, 'utf8'), 'TITLE\n');
});
