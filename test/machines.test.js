import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  displayPath, parseLsLine, remotePath, remoteWithin, sshHosts, unescapeSftp,
} from '../src/machines.js';
import { login, makeDirs, readEvents, request, startApp, textOf } from './helpers.js';

const FAKE_SFTP = fileURLToPath(new URL('./fixtures/fake-sftp.mjs', import.meta.url));
const FAKE_SSH = fileURLToPath(new URL('./fixtures/fake-ssh.mjs', import.meta.url));

test('ssh_config aliases, remote paths and sftp listings', () => {
  assert.deepEqual(sshHosts('Host my-pc this-pc\n  HostName 127.0.0.1\nhost=work.box\nHost *\nHost !bad gw?\nMatch all\n'), ['my-pc', 'this-pc', 'work.box']);
  assert.equal(remotePath('D:\\Projects\\毕业设计\\'), '/D:/Projects/毕业设计');
  assert.equal(remotePath('d:'), '/d:/');
  assert.equal(remotePath('/home/me/../me/work/'), '/home/me/work');
  assert.throws(() => remotePath('Projects'), /绝对路径/);
  assert.throws(() => remotePath('/a"b'), /路径格式/);
  assert.equal(displayPath('/D:/Projects/x'), 'D:\\Projects\\x');
  assert.equal(displayPath('/home/me'), '/home/me');
  assert.ok(remoteWithin('/D:/projects/X', '/d:/Projects'));
  assert.ok(!remoteWithin('/home/me/work2', '/home/me/work'));
  assert.equal(unescapeSftp('\\345\\255\\220 a\\\\b'), '子 a\\b');
  const now = new Date('2026-11-11T00:00:00');
  const a = parseLsLine('drwxr-xr-x    ? 1000 197121        0 Nov 10 12:00 My Docs', now);
  assert.deepEqual([a.type, a.name, a.size], ['dir', 'My Docs', 0]);
  const b = parseLsLine('-rw-r--r--    ? NT AUTHORITY SYSTEM   1234 Dec  3  2024 报告 一.pdf', now);
  assert.deepEqual([b.type, b.name, b.size], ['file', '报告 一.pdf', 1234]);
  assert.equal(new Date(b.mtime).getFullYear(), 2024);
  assert.equal(parseLsLine('lrwxrwxrwx    ? 0 0 13 Nov 11 01:45 link', now).type, 'link');
  assert.equal(parseLsLine('Remote working directory: /x', now), null);
});

let dirs;
let ctx;
let cookie;
let fake;

before(async () => {
  dirs = await makeDirs();
  fake = join(dirs.root, 'remote');
  const work = join(fake, 'home', 'me', 'work');
  await mkdir(join(work, '子 目录'), { recursive: true });
  await mkdir(join(work, 'AppData', 'Local'), { recursive: true });
  await mkdir(join(fake, 'home', 'me', 'secret'), { recursive: true });
  await mkdir(join(fake, 'home', 'me', 'other-proj'), { recursive: true });
  await mkdir(join(fake, 'home', 'me', '$RECYCLE.BIN'), { recursive: true });
  await writeFile(join(work, '报告 一.md'), '# 标题\n\n正文');
  await writeFile(join(work, '子 目录', 'a.txt'), 'hello');
  await writeFile(join(fake, 'home', 'me', 'other-proj', 'readme.txt'), 'outside roots');
  await writeFile(join(work, '.env'), 'TOKEN=x');
  await writeFile(join(work, 'big.bin'), Buffer.alloc(3000));
  await writeFile(join(fake, 'home', 'me', 'secret', 'key.txt'), 'nope');
  await symlink(join(fake, 'home', 'me', 'secret'), join(work, 'link'));
  await writeFile(join(dirs.root, 'ssh_config'), 'Host my-pc\n  HostName 127.0.0.1\nHost offline-pc\n');
  process.env.FAKE_SFTP_ROOT = fake;
  process.env.FAKE_SSH_STATE = join(dirs.root, 'ssh-state');
  process.env.FAKE_SSH_LOG = join(dirs.root, 'ssh.log');
  await mkdir(process.env.FAKE_SSH_STATE);
  await writeFile(process.env.FAKE_SSH_LOG, '');
  ctx = await startApp(dirs, {
    sftpBin: process.execPath, sftpPrefixArgs: [FAKE_SFTP], sshBin: process.execPath, sshPrefixArgs: [FAKE_SSH],
    sshConfigPath: join(dirs.root, 'ssh_config'), remoteMaxBytes: 2048,
  });
  cookie = await login(ctx.port, ctx.password);
});
after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

const get = (path) => request(ctx.port, 'GET', path, { cookie });
const post = (path, body) => request(ctx.port, 'POST', path, { body, cookie });
const q = (o) => Object.entries(o).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

test('remote machines: configured from ssh aliases, browsed read-only inside their roots', async () => {
  let res = await get('/api/machines');
  assert.deepEqual(res.json.sshHosts, ['my-pc', 'offline-pc']);
  assert.equal((await post('/api/machines', { name: 'PC', host: 'evil.example.com', roots: ['/home/me/work'] })).status, 400);
  assert.equal((await post('/api/machines', { name: 'PC', host: 'my-pc', roots: ['/'] })).status, 400);
  assert.equal((await post('/api/machines', { name: 'PC', host: 'my-pc', roots: ['C:\\Users\\me\\AppData'] })).status, 400);
  res = await post('/api/machines', { name: '我的电脑', host: 'my-pc', roots: ['/home/me/work'] });
  assert.equal(res.status, 201, res.text);
  const id = res.json.machine.id;
  const base = `/api/machines/${id}`;

  res = await get(`${base}/tree?${q({ root: '/home/me/work' })}`);
  assert.equal(res.status, 200, res.text);
  // Secrets, credential folders and symlinks are not listed; names with spaces and CJK are.
  assert.deepEqual(res.json.entries.map((e) => `${e.type}:${e.name}`), ['dir:子 目录', 'file:报告 一.md', 'file:big.bin']);
  assert.equal(res.json.rootDisplay, '/home/me/work');
  res = await get(`${base}/tree?${q({ root: '/home/me/work', path: '子 目录' })}`);
  assert.deepEqual(res.json.entries.map((e) => e.name), ['a.txt']);

  // Outside the root: refused by path, through a symlink, or by asking for another root.
  assert.equal((await get(`${base}/tree?${q({ root: '/home/me/work', path: '../secret' })}`)).status, 403);
  assert.equal((await get(`${base}/tree?${q({ root: '/home/me/work', path: 'link' })}`)).status, 403);
  assert.equal((await get(`${base}/file?${q({ root: '/home/me/work', path: 'link/key.txt' })}`)).status, 403);
  assert.equal((await get(`${base}/tree?${q({ root: '/home/me' })}`)).status, 403);
  assert.equal((await get(`${base}/tree?${q({ root: '/home/me/work/link' })}`)).status, 403);
  assert.equal((await get(`${base}/file?${q({ root: '/home/me/work', path: '.env' })}`)).status, 403);
  assert.equal((await get(`${base}/tree?${q({ root: '/home/me/work', path: 'AppData/Local' })}`)).status, 403);

  res = await get(`${base}/file?${q({ root: '/home/me/work', path: '报告 一.md' })}`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.file.kind, 'markdown');
  assert.equal(res.json.file.text, '# 标题\n\n正文');
  res = await get(`${base}/raw?${q({ root: '/home/me/work', path: '子 目录/a.txt', download: 1 })}`);
  assert.equal(res.text, 'hello');
  assert.match(res.headers['content-disposition'], /^attachment/);
  // Larger than the remote preview limit: described, not copied; its bytes stream on download.
  res = await get(`${base}/file?${q({ root: '/home/me/work', path: 'big.bin' })}`);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([res.json.file.kind, res.json.file.size], ['binary', 3000]);
  assert.match(res.json.file.note, /可以直接下载/);
  res = await get(`${base}/raw?${q({ root: '/home/me/work', path: 'big.bin' })}`);
  assert.equal(res.text.length, 3000);
  assert.equal((await get(`${base}/file?${q({ root: '/home/me/work', path: 'nope.txt' })}`)).status, 404);

  res = await get(`${base}/status?force=1`);
  assert.equal(res.json.machine.online, true);
});

test('an offline machine says so instead of spinning; remote projects warn before sending', async () => {
  let res = await post('/api/machines', { name: '家里的电脑', host: 'offline-pc', roots: ['D:\\Projects'] });
  assert.equal(res.status, 201, res.text);
  const off = res.json.machine;
  assert.deepEqual(off.roots, [{ path: '/D:/Projects', display: 'D:\\Projects' }]);
  res = await get(`/api/machines/${off.id}/tree?${q({ root: 'D:\\Projects' })}`);
  assert.equal(res.status, 503);
  assert.equal(res.json.offline, true);
  assert.match(res.json.error, /暂时连不上「家里的电脑」。SSH 连接被拒绝/);
  assert.equal((await get(`/api/machines/${off.id}/status`)).json.machine.online, false);
  // A project needs a reachable folder inside an allowed root.
  assert.equal((await post('/api/projects', { name: 'x', machineId: off.id, remoteDir: 'D:\\Projects\\x' })).status, 503);

  const pc = (await get('/api/machines')).json.machines.find((m) => m.host === 'my-pc');
  // Disk roots and credential directories cannot become project directories.
  assert.equal((await post('/api/projects', { name: 'disk-root', machineId: pc.id, remoteDir: '/' })).status, 400);
  assert.equal((await post('/api/projects', { name: 'cred-dir', machineId: pc.id, remoteDir: '/home/me/work/AppData' })).status, 403);
  assert.equal((await post('/api/projects', { name: 'recycle-dir', machineId: pc.id, remoteDir: '/home/me/$RECYCLE.BIN' })).status, 403);

  // Explorer-style browse: navigates from root into any non-sensitive folder, hiding credentials.
  res = await get(`/api/machines/${pc.id}/browse`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.selectable, false);
  assert.ok(res.json.entries.some((e) => e.type === 'dir' && e.name === 'home'));
  res = await get(`/api/machines/${pc.id}/browse?${q({ path: '/home/me' })}`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.selectable, true);
  assert.ok(res.json.entries.some((e) => e.name === 'other-proj'));
  assert.ok(!res.json.entries.some((e) => e.name === '$RECYCLE.BIN'));
  assert.equal((await get(`/api/machines/${pc.id}/browse?${q({ path: '/home/me/work/AppData' })}`)).status, 403);

  // A project picked outside configured roots succeeds and grants file-panel access only to that project folder.
  res = await post('/api/projects', { name: '外部项目', machineId: pc.id, remoteDir: '/home/me/other-proj' });
  assert.equal(res.status, 201, res.text);
  const extProj = res.json.project;
  assert.equal(extProj.remote.path, '/home/me/other-proj');
  res = await get(`/api/machines/${pc.id}/tree?${q({ root: '/home/me/other-proj' })}`);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json.entries.map((e) => e.name), ['readme.txt']);
  // Parent and sibling directories remain blocked by file panel scope.
  assert.equal((await get(`/api/machines/${pc.id}/tree?${q({ root: '/home/me' })}`)).status, 403);
  assert.equal((await get(`/api/machines/${pc.id}/tree?${q({ root: '/home/me/secret' })}`)).status, 403);
  // Deleting the project revokes its temporary scope automatically.
  assert.equal((await request(ctx.port, 'DELETE', `/api/projects/${extProj.id}`, { cookie })).status, 200);
  assert.equal((await get(`/api/machines/${pc.id}/tree?${q({ root: '/home/me/other-proj' })}`)).status, 403);

  res = await post('/api/projects', { name: '毕业设计', machineId: pc.id, remoteDir: '/home/me/work/子 目录' });
  assert.equal(res.status, 201, res.text);
  const project = res.json.project;
  assert.deepEqual([project.remote.path, project.remote.machine, project.remote.online], ['/home/me/work/子 目录', '我的电脑', true]);
  // The file panel browses the project's remote folder.
  res = await get(`/api/machines/${pc.id}/tree?${q({ root: project.remote.path })}`);
  assert.deepEqual(res.json.entries.map((e) => e.name), ['a.txt']);

  // Claude is told where the files are and how to reach them.
  res = await post('/api/conversations', { projectId: project.id, message: { text: 'handoff?' } });
  assert.equal(res.status, 201, res.text);
  let { events } = await readEvents(ctx.port, `/api/conversations/${res.json.conversation.id}/events?run=${res.json.run.id}&after=0`, cookie);
  assert.match(textOf(events), /项目文件在所有者的远程机器「我的电脑」上：\/home\/me\/work\/子 目录（服务器上的 SSH 别名 my-pc/);
  assert.doesNotMatch(textOf(events), /无法连接/);

  // A project on a machine that went offline: the owner is asked first.
  const machines = ctx.app.machines;
  const stored = machines.get(pc.id);
  stored.host = 'offline-pc';
  machines.status.delete(pc.id);
  const before = (await get('/api/conversations')).json.conversations.length;
  res = await post('/api/conversations', { projectId: project.id, message: { text: 'handoff?' } });
  assert.equal(res.status, 409);
  assert.equal(res.json.remoteOffline, true);
  assert.equal(res.json.stage, 'refused');
  assert.match(res.json.error, /SSH 连接被拒绝/);
  assert.doesNotMatch(res.text, /127\.0\.0|离线|Claude/);
  assert.equal((await get('/api/conversations')).json.conversations.length, before, 'no empty chat is left behind');
  res = await post('/api/conversations', { projectId: project.id, message: { text: 'handoff?' }, ignoreOffline: true });
  assert.equal(res.status, 201, res.text);
  ({ events } = await readEvents(ctx.port, `/api/conversations/${res.json.conversation.id}/events?run=${res.json.run.id}&after=0`, cookie));
  assert.match(textOf(events), /SSH 连接被拒绝）。不要反复尝试连接/);
  assert.doesNotMatch(textOf(events), /机器离线|127\.0\.0/);
  stored.host = 'my-pc';

  // A machine in use by a project cannot be removed.
  assert.equal((await request(ctx.port, 'DELETE', `/api/machines/${pc.id}`, { cookie })).status, 409);
  assert.equal((await request(ctx.port, 'DELETE', `/api/machines/${off.id}`, { cookie })).status, 200);
});

test('folders opened one after another share one SSH connection; an offline machine fails once', async () => {
  const sshCalls = async () => (await readFile(process.env.FAKE_SSH_LOG, 'utf8')).split('\n').filter(Boolean);
  const pc = (await get('/api/machines')).json.machines.find((m) => m.host === 'my-pc');
  for (const path of ['', '子 目录', '']) {
    const res = await get(`/api/machines/${pc.id}/tree?${q({ root: '/home/me/work', path, fresh: Math.random() })}`);
    assert.equal(res.status, 200, res.text);
  }
  const mine = (await sshCalls()).filter((l) => l.endsWith(' my-pc'));
  assert.equal(mine.filter((l) => l.startsWith('master')).length, 1, mine.join('\n'));
  assert.ok(mine.length <= 2, 'a fresh shared connection is not checked again on every folder');

  const off = (await post('/api/machines', { name: '关机的电脑', host: 'offline-pc', roots: ['D:\\Projects'] })).json.machine;
  const res = await get(`/api/machines/${off.id}/tree?${q({ root: 'D:\\Projects', path: 'sub' })}`);
  assert.equal(res.status, 503);
  assert.match(res.json.error, /SSH 连接被拒绝/);
});


test('a forced check clears the previous SSH failure and diagnostic', async () => {
  const pc = (await get('/api/machines')).json.machines.find((m) => m.host === 'my-pc');
  ctx.app.machines.observe(ctx.app.machines.get(pc.id))({ code: 255, stderr: 'Connection timed out during banner exchange' });
  const gate = await get(`/api/machines/${pc.id}/status`);
  assert.equal(gate.json.machine.stage, 'handshakeTimeout');
  const recovered = (await get(`/api/machines/${pc.id}/status?force=1`)).json.machine;
  assert.equal(recovered.online, true);
  assert.equal(recovered.error, null);
  assert.equal(recovered.stage, null);
});
