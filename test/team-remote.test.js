// A shared project on one of the owner's computers. The program that runs there is tested on this
// computer's own disk, so the same tests cover Windows paths on Windows and POSIX ones elsewhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SKIP_DIRS } from '../src/file-search.js';
import { remoteNameRules } from '../src/remote-paths.js';
import { FileError } from '../src/projects.js';
import { RemoteTeamFiles } from '../src/team-remote.js';
import { PROGRAM } from '../src/team-remote-link.js';
import { projectIO } from '../src/team-remote-worker.js';
import { client, makeDirs, request, startApp } from './helpers.js';
import { remoteFixture } from './fixtures/remote-work.mjs';

const WIN = process.platform === 'win32';
const rules = { ...remoteNameRules(), skip: [...SKIP_DIRS].map((s) => s.toLowerCase()) };

/** A project folder with things around it that nobody may reach. */
async function rig(t) {
  const top = await realpath(await mkdtemp(join(tmpdir(), 'aw-team-remote-')));
  t.after(() => rm(top, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(top, 'Projekt');
  const outside = join(top, 'outside');
  await Promise.all([mkdir(join(root, 'docs'), { recursive: true }), mkdir(join(root, 'inner'), { recursive: true }), mkdir(join(root, '.claude'), { recursive: true }),
    mkdir(join(root, 'node_modules', 'pkg'), { recursive: true }), mkdir(outside)]);
  await Promise.all([
    writeFile(join(outside, 'diary.md'), 'diary'), writeFile(join(outside, 'twin.md'), 'twin'),
    writeFile(join(root, 'CLAUDE.md'), '@docs/rules.md'), writeFile(join(root, 'docs', 'rules.md'), 'rules'), writeFile(join(root, 'docs', 'notes.md'), 'notes'),
    writeFile(join(root, 'inner', 'private.md'), 'private'), writeFile(join(root, '.env'), 'SECRET=1'), writeFile(join(root, 'server.pem'), 'SECRET'),
    writeFile(join(root, '.claude', 'settings.json'), '{}'), writeFile(join(root, 'node_modules', 'pkg', 'notes.md'), 'theirs'), writeFile(join(root, 'pinned.md'), 'pinned'),
  ]);
  await symlink(outside, join(root, 'way-out'), 'junction');
  await symlink(join(root, '.claude'), join(root, 'way-in'), 'junction');
  await link(join(outside, 'twin.md'), join(root, 'twin.md'));
  if (!WIN) await symlink(join(outside, 'diary.md'), join(root, 'diary-link.md'));
  const asked = [];
  const io = (action, path = '', extra = {}, data = 'new') => projectIO({
    action, path, root, others: [join(root, 'inner')], rules, pinned: ['pinned.md'], writable: true, max: 1024 * 1024, ...extra,
  }, async (facts) => { asked.push(facts); return Buffer.from(data); });
  const refused = (action, path, extra) => assert.rejects(io(action, path, extra), (err) => err.status >= 400 && err.status < 500, `${action} ${path}`);
  return { root, outside, io, refused, asked };
}

// What must lead nowhere on either kind of computer.
const ESCAPES = ['..', '../outside/diary.md', 'docs/../../outside/diary.md', '..\\outside\\diary.md', 'docs\\..\\..\\outside\\diary.md', 'way-out', 'way-out/diary.md', 'way-out\\diary.md',
  'way-in/settings.json', 'inner', 'inner/private.md', 'INNER/private.md', '.env', '.env.', '.env ', '.env::$DATA', 'docs/.env', 'server.pem', 'SERVER.PEM', '.claude/settings.json', '.CLAUDE/settings.json',
  '.git/config', 'twin.md', 'C:/Windows/win.ini', 'C:\\Windows\\win.ini', 'c:win.ini', '\\\\server\\share\\x.md', '//server/share/x.md', '\\\\?\\C:\\Windows\\win.ini', '\\\\.\\C:', '//./pipe/x',
  'PROJEK~1', 'docs/NOTES~1.MD', 'NUL', 'nul.txt', 'CON', 'docs/COM1', 'LPT1.md', 'aux.md', 'a\0b', 'docs/notes.md:stream', '/etc/passwd', '~/.ssh/id_rsa', '.mambabot-trash', '.mambabot-trash/x', 'AppData/x', 'cookies/x'];

test('nothing outside the folder, hidden, secret or of another project can be opened or changed', async (t) => {
  const { root, outside, io, refused, asked } = await rig(t);
  for (const path of [...ESCAPES, ...(WIN ? [] : ['diary-link.md'])]) {
    for (const action of ['stat', 'read', 'list']) await refused(action, path);
    // A path that starts at the disk's root is a plain name inside the project, as for local ones.
    if (/^\/(etc|\/server|\/\.)|^\\\\server/.test(path)) continue;
    // Where upper and lower case differ this is no spelling of the other project's folder, but a new name.
    if (path.startsWith('INNER') && !await stat(join(root, 'INNER')).catch(() => null)) continue;
    for (const extra of [{}, { replace: true }]) await refused('save', path, extra);
    for (const action of ['mkdir', 'remove']) await refused(action, path);
    await refused('rename', path, { to: 'mine.md' });
    await refused('rename', 'docs/notes.md', { to: path });
  }
  assert.deepEqual(asked, [], 'and nobody was asked to let it through');
  assert.equal(await readFile(join(outside, 'diary.md'), 'utf8'), 'diary');
  assert.equal(await readFile(join(outside, 'twin.md'), 'utf8'), 'twin');
  assert.equal(await readFile(join(root, '.env'), 'utf8'), 'SECRET=1');
  assert.deepEqual((await io('list')).entries.map((e) => e.name), ['docs', 'node_modules', 'CLAUDE.md', 'pinned.md']);
  assert.deepEqual((await io('find', '', { query: 'private' })).files, []);
  assert.deepEqual((await io('find', '', { query: 'diary' })).files, []);
  assert.deepEqual((await io('find', '', { query: 'notes' })).files, ['docs/notes.md'], 'not in node_modules');
  assert.deepEqual((await io('find', '', { query: 'settings' })).files, []);
});

test('the folder itself: not a link to another one, no whole disk, no home folder', async (t) => {
  const { root, outside, io } = await rig(t);
  const { homedir } = await import('node:os');
  const { parse } = await import('node:path');
  for (const at of [join(root, 'way-out'), parse(root).root, homedir(), join(outside, 'missing')]) await assert.rejects(io('list', '', { root: at }), at);
});

test('what steers the owner\'s AI, and git\'s own files, are for the owner', async (t) => {
  const { root, io, asked } = await rig(t);
  await mkdir(join(root, 'bare.git'));
  await writeFile(join(root, 'bare.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(root, 'bare.git', 'config'), 'x');
  const reasons = async (action, path, extra) => io(action, path, extra).then(() => null, (err) => err.reason);
  for (const path of ['CLAUDE.md', 'claude.MD', 'AGENTS.md', 'docs/GEMINI.md', 'docs/rules.md', 'DOCS/Rules.md', 'pinned.md']) {
    if (!WIN && path === 'DOCS/Rules.md') continue; // another file there
    assert.equal(await reasons('save', path, { replace: true }), 'steering', path);
    assert.ok(['steering', 'exists'].includes(await reasons('rename', 'docs/notes.md', { to: path })), path);
  }
  for (const path of ['HEAD', 'sub/head', 'bare.git/config', 'bare.git/hooks/post-commit']) assert.equal(await reasons('save', path, { replace: true }), 'git', path);
  assert.equal(await reasons('save', 'docs/notes.md', { replace: true, writable: false }), 'readonly');
  assert.deepEqual(asked, []);
  assert.equal((await io('read', 'docs/rules.md')).locked, true);
  assert.equal((await io('read', 'docs/notes.md')).locked, false);
});

test('a save counts against the version it was made from, and the old one is kept', async (t) => {
  const { root, io } = await rig(t);
  const at = join(root, 'docs', 'notes.md');
  const read = await io('read', 'docs/notes.md');
  // Same size, same date: only the content tells.
  await writeFile(at, 'other');
  const when = new Date(read.mtimeMs);
  await utimes(at, when, when);
  const reason = (extra, path = 'docs/notes.md') => io('save', path, extra).then(() => null, (err) => [err.status, err.reason]);
  assert.deepEqual(await reason({ revision: read.revision }), [409, 'changed']);
  assert.deepEqual(await reason({ mtimeMs: 5 }), [409, 'changed']);
  assert.deepEqual(await reason({}), [409, 'exists']);
  assert.deepEqual(await reason({ revision: read.revision }, 'docs/moved.md'), [409, 'gone']);
  assert.equal(await readFile(at, 'utf8'), 'other');

  const now = await io('read', 'docs/notes.md');
  const saved = await io('save', 'docs/notes.md', { revision: now.revision });
  assert.equal(saved.revision, (await io('read', 'docs/notes.md')).revision);
  assert.equal(await readFile(at, 'utf8'), 'new');
  const trash = join(root, '.mambabot-trash');
  assert.deepEqual(await Promise.all((await readdir(trash)).map((n) => readFile(join(trash, n), 'utf8'))), ['other']);

  // Written by somebody else between the check and the permit.
  const later = projectIO({ action: 'save', path: 'docs/notes.md', root, others: [], rules, writable: true, max: 1e6, revision: saved.revision }, async () => {
    await writeFile(at, 'just now');
    return Buffer.from('mine');
  });
  await assert.rejects(later, (err) => err.reason === 'changed');
  assert.equal(await readFile(at, 'utf8'), 'just now');
  assert.deepEqual((await readdir(join(root, 'docs'))).sort(), ['notes.md', 'rules.md'], 'nothing left behind');
});

test('new files and folders, renaming and removing; a full folder stays', async (t) => {
  const { root, io, refused } = await rig(t);
  assert.equal((await io('save', 'neu/tief/a.md')).replaced, false);
  assert.equal(await readFile(join(root, 'neu', 'tief', 'a.md'), 'utf8'), 'new');
  await io('mkdir', 'leer');
  await refused('remove', 'neu');
  await refused('rename', 'neu/tief', { to: 'neu/tief/drin' });
  await refused('rename', 'neu/tief/a.md', { to: 'docs/notes.md' });
  await io('rename', 'neu/tief/a.md', { to: 'docs/b.md' });
  await io('remove', 'docs/b.md');
  await io('remove', 'leer');
  assert.deepEqual((await readdir(join(root, 'docs'))).sort(), ['notes.md', 'rules.md']);
  assert.equal((await readdir(join(root, '.mambabot-trash'))).length, 2);
});

test('the program travels as one module and answers over stdin', async (t) => {
  const { root } = await rig(t);
  assert.ok(!/from '\.\//.test(PROGRAM), 'it imports nothing of this server');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `const m=await import("data:text/javascript;base64,"+process.env.P);await m.serve();process.stdin.destroy()`], {
    env: { ...process.env, P: Buffer.from(PROGRAM).toString('base64') }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stdin.write(`${JSON.stringify({ action: 'save', path: 'x.md', root, others: [], rules, writable: true, max: 1e6 })}\n`);
  child.stdin.end(); // the line drops before the permit
  await new Promise((done) => { child.once('close', done); });
  assert.deepEqual(out.trim().split('\n').map((l) => JSON.parse(l).ready || JSON.parse(l).status), [true, 499]);
  assert.equal(await stat(join(root, 'x.md')).catch(() => null), null);
});

/* ---------- through the server ---------- */

const q = (path) => `?path=${encodeURIComponent(path)}`;
function put(port, origin, path, data, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path, headers: { Host: `127.0.0.1:${port}`, Origin: origin, ...headers } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end(data);
  });
}

test('members work in the original folder; readers, removed members and an unwritable computer do not', async (t) => {
  const ctx = await remoteFixture();
  t.after(() => ctx.close());
  const { project, cwd, m } = ctx;
  const owner = await client(ctx);
  const root = `/api/projects/${project.id}/team`;
  const target = join(cwd, 'item.txt');
  await writeFile(target, 'one\r\ntwo\r\n');
  await writeFile(join(cwd, 'AGENTS.md'), '@instructions.md');
  await writeFile(join(cwd, 'instructions.md'), 'policy');
  await writeFile(join(cwd, '.hidden'), 'private');
  await mkdir(join(cwd, 'nested'));
  const { machines } = ctx.app;
  // The other project is known under another entry for the same computer.
  machines.items.push({ ...m, id: '11111111-1111-4111-8111-111111111111', name: '同一台' });
  await ctx.app.taskMcp.projects.projects.create({ name: 'Other', remote: { machineId: machines.items.at(-1).id, path: `${project.remote.path}/nested` } });
  const invite = async (name, role) => {
    const { link: secret, personId } = await owner.api('POST', `${root}/members`, { name, role, confirmRemote: true });
    const joined = await request(ctx.port, 'POST', '/api/team/join', { body: { link: secret } });
    const cookie = joined.headers['set-cookie'][0].split(';')[0];
    return { personId, cookie, call: (path, method = 'GET', body = undefined) => request(ctx.port, method, `/api/team/projects/${project.id}${path}`, { cookie, body }) };
  };
  assert.equal((await request(ctx.port, 'POST', `${root}/members`, { body: { name: 'Member', role: 'editor' }, cookie: owner.cookie })).status, 400, 'the owner says yes to a folder of his computer');
  const pal = await invite('Pal', 'editor');
  const guest = await invite('Guest', 'viewer');
  assert.equal((await request(ctx.port, 'PATCH', `/api/machines/${m.id}`, { body: { host: 'other' }, cookie: owner.cookie })).status, 409);

  const { entries } = (await pal.call('/tree')).json;
  assert.ok(entries.some((e) => e.path === 'item.txt') && !entries.some((e) => ['nested', '.hidden'].includes(e.name)));
  assert.deepEqual((await pal.call('/find?q=ITEM')).json.files, ['item.txt']);
  for (const path of ['nested', '.hidden', '../.mambabot', '.codex', `${cwd}`]) assert.equal((await pal.call(`/tree${q(path)}`)).status, 404, path);
  assert.equal((await pal.call(`/file${q('instructions.md')}`)).json.file.locked, true);

  const opened = await pal.call(`/file${q('item.txt')}`);
  const { file } = opened.json;
  assert.equal(file.text.replaceAll('\r', ''), 'one\ntwo\n');
  for (const word of [cwd, cwd.replaceAll('\\', '\\\\'), project.remote.path, m.name, m.host]) assert.ok(!opened.text.includes(word), 'where it lies is not the member\'s business');
  const save = (who, body) => who.call('/file', 'PUT', { path: 'item.txt', ...body });
  assert.equal((await save(guest, { content: 'x', revision: file.revision })).status, 403);
  assert.equal((await save(pal, { content: 'blind' })).status, 409);
  await writeFile(target, 'somebody else\r\n');
  const stale = await save(pal, { content: 'one\nthree\n', revision: file.revision, mtimeMs: file.mtimeMs });
  assert.deepEqual([stale.status, /修改/.test(stale.json.error)], [409, true]);
  await writeFile(target, 'one\r\ntwo\r\n');
  assert.equal((await save(pal, { content: 'one\nthree\n', revision: file.revision })).status, 200);
  assert.equal(await readFile(target, 'utf8'), 'one\r\nthree\r\n', 'line ends stay');
  assert.match((await owner.api('GET', root)).team.activity[0].what, /改了 item\.txt/);

  // The rest of what members do in a local project.
  assert.equal((await pal.call('/file', 'PUT', { path: 'neu/plan.md', content: 'plan' })).status, 200);
  assert.equal((await pal.call('/rename', 'POST', { from: 'neu/plan.md', to: 'plan.md' })).status, 200);
  assert.equal((await pal.call(`/file${q('plan.md')}`, 'DELETE')).status, 200);
  assert.equal((await pal.call('/folder', 'POST', { path: 'material' })).status, 201);
  const up = await pal.call('/uploads', 'POST', { path: 'material/clip.bin', size: 5 });
  assert.equal(up.status, 201, up.text);
  assert.equal(await put(ctx.port, ctx.origin, `/api/team/projects/${project.id}/uploads/${up.json.id}?i=0`, 'hello', { Cookie: pal.cookie }), 200);
  assert.equal((await pal.call(`/uploads/${up.json.id}/finish`, 'POST', {})).status, 200);
  assert.equal(await readFile(join(cwd, 'material', 'clip.bin'), 'utf8'), 'hello');
  assert.equal((await pal.call(`/raw${q('material/clip.bin')}`)).text, 'hello');
  assert.equal((await pal.call('/uploads', 'POST', { path: 'material/clip.bin', size: 5 })).status, 409);
  assert.equal((await pal.call('/uploads', 'POST', { path: 'big.bin', size: 21 * 1024 * 1024 })).status, 413);
  for (const [path, method, body] of [['/folder', 'POST', { path: 'x' }], ['/uploads', 'POST', { path: 'x', size: 1 }], [`/file${q('item.txt')}`, 'DELETE'], ['/rename', 'POST', { from: 'item.txt', to: 'x' }]]) {
    assert.equal((await guest.call(path, method, body)).status, 403, path);
  }

  // Removed while the save is on its way (the computer has just said it is ready): it does not arrive.
  const last = (await pal.call(`/file${q('item.txt')}`)).json.file;
  const files = new RemoteTeamFiles({ projects: ctx.app.taskMcp.projects.projects, machines, hosts: ctx.hosts, pinnedOf: async () => [], dir: ctx.home });
  t.after(() => files.close());
  let asked = 0;
  const authorize = () => { asked += 1; if (asked > 1) throw new FileError(404, 'no longer a member'); };
  await assert.rejects(files.write(project.id, 'item.txt', 'too late', { revision: last.revision, authorize }), /no longer a member/);
  assert.equal(asked, 2);
  assert.equal(await readFile(target, 'utf8'), 'one\r\nthree\r\n');
  assert.equal((await files.read(project.id, 'item.txt')).info.revision, last.revision, 'the next request is served as ever');
  await owner.api('DELETE', `${root}/members/${pal.personId}`);
  assert.ok([401, 404].includes((await pal.call(`/file${q('item.txt')}`)).status));
  assert.ok([401, 404].includes((await save(pal, { content: 'too late', revision: last.revision })).status));

  m.writable = false;
  await owner.api('PATCH', `${root}/members/${guest.personId}`, { role: 'editor' });
  const readonly = await save(guest, { content: 'x', revision: last.revision });
  assert.deepEqual([readonly.status, /没有开放写入/.test(readonly.json.error)], [403, true]);
  assert.equal((await guest.call('/tree')).json.entries.find((e) => e.name === 'item.txt').locked, true);
});

test('a computer that is off is named as the reason, to a mounted instance as well', async (t) => {
  const ctx = await remoteFixture();
  const b = await makeDirs();
  const guest = await startApp(b, { workspaceTransport: {
    resolve: async () => [{ address: '1.1.1.1', family: 4 }],
    post: (url, opts, cb) => http.request(ctx.origin + url.pathname + url.search, { ...opts, lookup: undefined }, cb),
  } });
  t.after(async () => { await guest.app.close(); await ctx.close(); await b.cleanup(); });
  const owner = await client(ctx);
  const B = await client(guest);
  const { link: secret } = await owner.api('POST', `/api/projects/${ctx.project.id}/team/members`, { name: 'Pal', role: 'editor', confirmRemote: true });
  const { mount } = await B.api('POST', '/api/mounts', { invitation: `https://team.example/team#${secret}` });
  await writeFile(join(ctx.cwd, 'a.md'), 'a');
  const at = (path, method = 'GET', body = undefined) => request(guest.port, method, `/api/mounts/${mount.id}${path}`, { cookie: B.cookie, body });
  assert.equal((await at(`/file${q('a.md')}`)).json.file.text, 'a');
  ctx.hosts.spawnImpl = () => spawn(process.execPath, ['-e', 'process.stderr.write("ssh: connect to host x port 22: Connection refused\\n");process.exit(255)'], { stdio: ['pipe', 'pipe', 'pipe'] });
  for (const relay of ctx.relays) relay.kill(); // the connection in use breaks as well
  for (const res of [await at('/tree'), await at(`/file${q('a.md')}`), await at('/file', 'PUT', { path: 'a.md', content: 'b', mtimeMs: 1 })]) {
    assert.equal(res.status, 424);
    assert.match(res.json.error, /项目所在的电脑现在连不上/);
  }
  assert.equal((await B.api('GET', '/api/mounts')).mounts[0].inactive, undefined, 'the workspace itself is still there');
  assert.equal((await at('')).status, 200);
  ctx.app.devices.remoteHosts.items.length = 0;
  assert.match((await at('/tree')).json.error, /设备中心/);
});

test('large files and media stream over SFTP, after the check there and by range', async (t) => {
  const ctx = await remoteFixture();
  t.after(() => ctx.close());
  const owner = await client(ctx);
  const { link: secret } = await owner.api('POST', `/api/projects/${ctx.project.id}/team/members`, { name: 'Pal', role: 'viewer', confirmRemote: true });
  const cookie = (await request(ctx.port, 'POST', '/api/team/join', { body: { link: secret } })).headers['set-cookie'][0].split(';')[0];
  const get = (path, headers) => request(ctx.port, 'GET', `/api/team/projects/${ctx.project.id}${path}`, { cookie, headers });
  await writeFile(join(ctx.cwd, 'clip.mp4'), 'film');
  await writeFile(join(ctx.cwd, 'big.bin'), Buffer.alloc(3000, 1));
  await writeFile(join(ctx.cwd, '.secret.mp4'), 'no');
  const { machines } = ctx.app;
  machines.maxFile = 2000;
  const asked = [];
  let released = 0;
  machines.raw = async (id, root, path) => {
    asked.push(path);
    const { Readable } = await import('node:stream');
    const data = await readFile(join(ctx.cwd, path));
    return { name: path, size: data.length, type: 'video/mp4', etag: '"x"', open: (s, e) => Readable.from([data.subarray(s, e + 1)]), release: () => { released += 1; } };
  };
  const { file } = (await get(`/file${q('clip.mp4')}`)).json;
  assert.equal(file.kind, 'video');
  const part = await get(`/raw${q('clip.mp4')}`, { Range: 'bytes=1-2' });
  assert.deepEqual([part.status, part.text], [206, 'il']);
  const big = (await get(`/file${q('big.bin')}`)).json.file;
  assert.deepEqual([big.kind, big.size], ['binary', 3000]);
  assert.equal((await get(`/raw${q('big.bin')}`)).text.length, 3000);
  assert.equal((await get(`/raw${q('.secret.mp4')}`)).status, 404);
  assert.deepEqual(asked, ['clip.mp4', 'big.bin'], 'asked for only what the check let through');
  for (let i = 0; i < 5; i += 1) assert.equal((await get(`/raw${q('clip.mp4')}`)).text, 'film', 'every place is given back');
  assert.ok(released >= 7);
});

test('one invitation: find the reply, raise an Issue, fix the original file, see the next reply, close', async (t) => {
  const ctx = await remoteFixture();
  t.after(() => ctx.close());
  const owner = await client(ctx);
  const root = `/api/projects/${ctx.project.id}/team`;
  const target = join(ctx.cwd, 'config.json');
  await writeFile(target, '{"path":"alt"}');
  const { store } = ctx.app;
  const conv = await store.create();
  Object.assign(conv, { projectId: ctx.project.id, title: '黑屏', leafId: 'b', messages: [
    { id: 'a', role: 'user', parentId: null, parts: [{ type: 'text', text: '为什么黑屏' }] },
    { id: 'b', role: 'assistant', parentId: 'a', status: 'done', parts: [{ type: 'text', text: '素材路径写错了，在 config.json' }] },
  ] });
  await store.saveNow(conv);
  await owner.api('PUT', `${root}/sharing`, { mode: 'all', ai: 'standard', include: [], exclude: [], revision: 0 });
  const { link: secret } = await owner.api('POST', `${root}/members`, { name: 'Pal', role: 'editor', confirmRemote: true });
  const cookie = (await request(ctx.port, 'POST', '/api/team/join', { body: { link: secret } })).headers['set-cookie'][0].split(';')[0];
  const pal = async (path, method = 'GET', body = undefined) => {
    const res = await request(ctx.port, method, `/api/team/projects/${ctx.project.id}${path}`, { cookie, body });
    assert.ok(res.status < 300, `${method} ${path}: ${res.text}`);
    return res.json;
  };
  const [hit] = (await pal(`/chat-search?q=${encodeURIComponent('素材路径')}`)).matches;
  const { task } = await pal('/tasks', 'POST', { issue: true, title: '路径错了', source: { kind: 'live', convId: hit.convId, ref: hit.ref } });
  const { file } = await pal(`/file${q('config.json')}`);
  await pal('/file', 'PUT', { path: 'config.json', content: '{"path":"neu"}', revision: file.revision, issueId: task.id });
  assert.equal(await readFile(target, 'utf8'), '{"path":"neu"}', 'on the computer itself');
  const mine = (await owner.api('GET', root)).team;
  assert.equal(mine.tasks[0].comments[0].file, 'config.json');
  conv.messages.push({ id: 'c', role: 'user', parentId: 'b', parts: [{ type: 'text', text: '再验证一次' }] }, { id: 'd', role: 'assistant', parentId: 'c', status: 'done', parts: [{ type: 'text', text: '好了，画面正常' }] });
  conv.leafId = 'd';
  store.touch(conv);
  await store.saveNow(conv);
  assert.equal((await pal(`/live/${conv.id}`)).messages.at(-1).text, '好了，画面正常');
  await pal(`/tasks/${task.id}`, 'PATCH', { action: 'close' });
  assert.equal((await owner.api('GET', root)).team.tasks[0].status, 'done');
});
