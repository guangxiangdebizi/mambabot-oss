import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { client, makeDirs, request, startApp } from './helpers.js';
import { TeamStore } from '../src/team-store.js';
import { visitMessages } from '../src/visit-store.js';

test('live attachments and follow-up links stay on the original message segment', () => {
  const conv = { leafId: 'msg', messages: [{ id: 'msg', role: 'assistant', status: 'done', parts: [
    { type: 'text', text: 'before' },
    { type: 'followup', text: '', attachments: [{ id: 'user-file', name: 'input' }] },
    { type: 'followup', text: 'pending', undelivered: true },
    { type: 'text', text: 'after' },
    { type: 'file', attachment: { id: 'result', name: 'output' } },
  ] }] };
  assert.deepEqual(visitMessages(conv, { references: true, media: true }).map(m => [m.ref, m.files?.[0]?.id]), [
    ['msg:0', undefined], ['msg:1', 'user-file'], ['msg:2', 'result'],
  ]);
  assert.deepEqual(visitMessages(conv, { references: true }).map(m => m.ref), ['msg:0', 'msg:2']);
});

test('membership lifetime applies to the browser, mounts, unspent invites and AI independently of cookie renewal', async (t) => {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  let now = Date.now();
  const load = () => new TeamStore(dirs.dataDir, { now: () => now }).load();
  const team = await load();
  const { personId, invite } = await team.addMember('one', { name: 'Guest', role: 'viewer', accessUntil: now + 3000 });
  const { person, cookie } = await team.join(invite);
  const ai = await team.newToken('one', personId);
  await team.addMember('two', { personId, role: 'editor' });
  const other = await team.newInvite(personId, undefined, 'two');
  const key = await team.mount(await team.newInvite(personId, undefined, 'one'));
  const unused = await team.newInvite(personId, undefined, 'one');
  assert.equal(team.byToken(key).projectId, 'one');
  assert.ok(team.byToken(ai));
  assert.equal(team.actor('one', person).role, 'viewer');
  now += 3000;
  const restored = await load();
  assert.equal(restored.byToken(key), null);
  assert.equal(restored.byToken(ai), null);
  assert.equal(restored.memberCount('one'), 0);
  assert.equal(restored.actor('one', restored.personOfCookie(cookie)), null);
  assert.deepEqual(restored.projectsOf(personId), [{ projectId: 'two', role: 'editor' }]);
  await assert.rejects(restored.join(unused), { status: 410 });
  assert.equal(restored.invitation(other).projectId, 'two');
  await assert.rejects(restored.setRole('one', personId, 'manager', now), { status: 400 });
  assert.equal(restored.member('one', personId).role, 'viewer');
  team.close();
  restored.close();
});

test('downgrade and expiry release ongoing work without discarding a delivered result', async (t) => {
  const dirs = await makeDirs();
  let now = Date.now();
  const team = await new TeamStore(dirs.dataDir, { now: () => now }).load();
  t.after(() => { team.close(); return dirs.cleanup(); });
  const { personId } = await team.addMember('game', { name: 'tester', role: 'editor', accessUntil: now + 10000 });
  const member = team.actor('game', team.person(personId));
  const owner = { kind: 'owner', id: 'owner', name: 'Owner' };
  const { id } = await team.addTask('game', owner, { title: 'level' });
  await team.stepTask('game', member, id, { action: 'claim' });
  await team.setRole('game', personId, 'viewer');
  assert.equal(team.tasks('game')[0].status, 'open');
  await team.setRole('game', personId, 'editor');
  await team.stepTask('game', member, id, { action: 'claim' });
  await team.stepTask('game', member, id, { action: 'submit', result: 'Complete' });
  now += 10000;
  assert.equal(team.tasks('game')[0].status, 'review');
  await team.stepTask('game', owner, id, { action: 'accept' });
  const task = await team.stepTask('game', owner, id, { action: 'reopen' });
  assert.equal(task.status, 'open');
  assert.equal(task.result, 'Complete');
});

test('two instances: one project, separate local projects and project-scoped identity across restarts', async (t) => {
  const a = await makeDirs();
  const b = await makeDirs();
  let host = await startApp(a);
  const transport = {
    resolve: async (name) => [{ address: name === 'team.example' ? '1.1.1.1' : '127.0.0.1', family: 4 }],
    post: (url, options, cb) => {
      assert.equal(url.hostname, 'team.example');
      assert.ok(!options.headers.Cookie);
      return http.request(host.origin + url.pathname + url.search, { ...options, lookup: undefined }, cb);
    },
  };
  let guest = await startApp(b, { workspaceTransport: transport });
  t.after(async () => {
    await Promise.all([host.app.close(), guest.app.close()]);
    await Promise.all([a.cleanup(), b.cleanup()]);
  });
  let A = await client(host);
  let B = await client(guest);
  const { project } = await A.api('POST', '/api/projects', { name: 'Game' });
  const { project: privateProject } = await A.api('POST', '/api/projects', { name: 'Other' });
  const { project: sameName } = await B.api('POST', '/api/projects', { name: 'Game' });
  const team = '/api/projects/' + project.id + '/team';
  const invite = await A.api('POST', team + '/members', { name: 'Pal', role: 'viewer', accessUntil: Date.now() + 3600_000 });
  const body = { invitation: 'https://team.example/team#' + invite.link };
  const atB = (method, path, body) => request(guest.port, method, path, { body, cookie: B.cookie });
  assert.equal((await request(guest.port, 'GET', '/api/mounts')).status, 401);
  assert.equal((await atB('POST', '/api/mounts', { invitation: body.invitation.replace('https:', 'http:') })).status, 400);
  assert.equal((await atB('POST', '/api/mounts', { invitation: body.invitation.replace('team.example', 'private.example') })).status, 502);
  const preview = await B.api('POST', '/api/mounts/preview', body);
  assert.equal(preview.name, 'Game');
  assert.equal(preview.role, 'viewer');
  const { mount } = await B.api('POST', '/api/mounts', body);
  assert.ok(!mount.key && !mount.token && !JSON.stringify(mount).includes(invite.link));
  const route = '/api/mounts/' + mount.id;
  assert.equal((await atB('POST', '/api/mounts', body)).status, 410);
  const listed = await B.api('GET', '/api/projects');
  assert.equal(listed.projects[0].id, sameName.id);
  assert.deepEqual(listed.mounts, [mount]);
  assert.equal((await B.api('GET', route)).me.role, 'viewer');
  assert.equal((await atB('POST', route + '/tasks', { title: 'Denied' })).status, 403);
  assert.equal((await atB('POST', route + '/discussion', { text: 'Denied' })).status, 403);
  assert.equal((await atB('GET', route + '/key')).status, 404);
  const member = team + '/members/' + invite.personId;
  await A.api('PATCH', member, { role: 'editor' });
  await B.api('POST', route + '/tasks', { title: 'Beta' });
  await B.api('POST', route + '/discussion', { text: 'Hello host' });
  await A.api('POST', team + '/discussion', { text: 'Hello guest' });
  await B.api('PUT', route + '/file', { path: 'notes.md', content: 'Shared file' });
  assert.equal(await readFile(join(project.dir, 'notes.md'), 'utf8'), 'Shared file');
  await writeFile(join(project.dir, 'notes.md'), 'Changed');
  const raw = await atB('GET', route + '/raw?path=notes.md');
  assert.equal(raw.text, 'Changed');
  assert.equal(raw.headers['set-cookie'], undefined);
  assert.equal((await A.api('GET', team)).team.tasks[0].title, 'Beta');
  assert.equal((await atB('PUT', route + '/manage/about', { about: 'Denied' })).status, 403);
  await A.api('PATCH', member, { role: 'manager' });
  await B.api('PUT', route + '/manage/about', { about: 'Allowed' });
  const other = await A.api('POST', team + '/members', { name: 'Guest', role: 'viewer' });
  await B.api('PATCH', route + '/manage/members/' + other.personId, { role: 'editor' });
  assert.equal((await atB('PATCH', route + '/manage/members/' + other.personId, { role: 'manager' })).status, 403);
  const create = async (projectId) => {
    const conv = await host.app.store.create();
    conv.projectId = projectId;
    conv.messages = [{ id: 'one', role: 'user', parentId: null, parts: [{ type: 'text', text: 'sample' }] }];
    conv.leafId = 'one';
    await host.app.store.saveNow(conv);
    return conv;
  };
  const own = await create(project.id);
  const hidden = await create(privateProject.id);
  assert.deepEqual((await B.api('GET', route)).published, []);
  assert.equal((await request(host.port, 'PUT', team + '/published/' + hidden.id, { cookie: A.cookie, body: {} })).status, 404);
  await A.api('PUT', team + '/published/' + own.id, {});
  own.messages[0].parts[0].text = 'private change';
  assert.deepEqual((await B.api('GET', route + '/published/' + own.id)).messages, [{ role: 'user', text: 'sample' }]);
  await A.api('DELETE', team + '/published/' + own.id);
  assert.equal((await atB('GET', route + '/published/' + own.id)).status, 404);
  await Promise.all([host.app.close(), guest.app.close()]);
  host = await startApp(a);
  guest = await startApp(b, { workspaceTransport: transport });
  A = await client(host);
  B = await client(guest);
  const fresh = await B.api('GET', route);
  assert.equal(fresh.about, 'Allowed');
  assert.equal(fresh.me.role, 'manager');
  assert.deepEqual(fresh.discussion.map((x) => x.text), ['Hello guest', 'Hello host']);
  const newLink = await A.api('POST', member + '/link', {});
  const again = await B.api('POST', '/api/mounts', { invitation: 'https://team.example/team#' + newLink.link });
  assert.equal(again.mount.id, mount.id);
  await A.api('PATCH', member, { role: 'viewer' });
  assert.equal((await atB('PUT', route + '/file', { path: 'no.txt', content: 'denied' })).status, 403);
  await A.api('DELETE', member);
  assert.equal((await atB('GET', route)).status, 410);
  assert.equal((await B.api('GET', '/api/projects')).mounts[0].inactive, true);
  await B.api('DELETE', route);
  assert.equal((await B.api('GET', '/api/projects')).mounts.length, 0);
  assert.equal((await A.api('GET', team)).team.tasks[0].title, 'Beta');
});

test('mounted AI, direct AI and browser share the current policy, not the owner account', async (t) => {
  const a = await makeDirs();
  const b = await makeDirs();
  const host = await startApp(a);
  const guest = await startApp(b, { workspaceTransport: {
    resolve: async () => [{ address: '1.1.1.1', family: 4 }],
    post: (url, opts, cb) => http.request(host.origin + url.pathname + url.search, { ...opts, lookup: undefined }, cb),
  } });
  t.after(async () => {
    await Promise.all([host.app.close(), guest.app.close()]);
    await Promise.all([a.cleanup(), b.cleanup()]);
  });
  const A = await client(host);
  const B = await client(guest);
  const { project } = await A.api('POST', '/api/projects', { name: 'Shared' });
  const root = '/api/projects/' + project.id + '/team';
  const invite = await A.api('POST', root + '/members', { name: 'Partner', role: 'manager' });
  const member = root + '/members/' + invite.personId;
  const call = (name, args = {}) => guest.app.taskMcp.call(name, args);
  const invitation = 'MB1.' + Buffer.from('https://team.example').toString('base64url') + '.' + invite.link;
  const preview = await call('preview_workspace_invite', { invitation });
  assert.equal(preview.name, 'Shared');
  assert.equal(preview.replace, false);
  assert.deepEqual((await call('list_workspaces')).mounts, []);
  const { mount } = await call('add_workspace', { invitation });
  assert.equal(JSON.stringify(mount).includes(invite.link), false);
  assert.deepEqual((await call('list_projects')).mounts, [mount]);
  await assert.rejects(call('add_workspace', { invitation }), /用过/);
  const workspaceId = mount.id;
  const read = (action, fields) => call('read_workspace', { workspaceId, action, ...fields });
  const write = (action, fields) => call('update_workspace', { workspaceId, action, ...fields });
  const route = '/api/mounts/' + mount.id;
  const atB = path => request(guest.port, 'GET', route + path, { cookie: B.cookie });
  const method = (path, body) => request(host.port, 'PUT', root + path, { cookie: A.cookie, body });
  const settings = { mode: 'all', ai: 'read', include: [], exclude: [], revision: 0 };
  const create = async (projectId, title, extra) => {
    const c = await host.app.store.create();
    Object.assign(c, { projectId, title, leafId: '2', messages: [
      { id: '1', role: 'user', parentId: null, parts: [{ type: 'text', text: 'hello<mambabot-rules>internal</mambabot-rules>' }] },
      { id: '2', role: 'assistant', parentId: '1', status: 'running', parts: [{ type: 'text', text: 'draft' }, { type: 'tool', text: 'internal' }] },
    ], ...extra });
    await host.app.store.saveNow(c);
    return c;
  };
  const c = await create(project.id, 'Main');
  const hidden = await create(project.id, 'Hidden');
  const fork = await create(project.id, 'Fork', { forkedFrom: { convId: hidden.id } });
  const other = await create('other', 'Other');
  const archived = await create(project.id, 'Archive', { archived: true });
  const live = '/live/' + c.id;
  assert.equal((await atB(live)).status, 404);
  await A.api('PUT', root + '/published/' + hidden.id, {});
  assert.equal((await method('/sharing', { ...settings, include: [other.id] })).status, 400);
  assert.equal((await method('/sharing', { ...settings, ai: 'admin' })).status, 400);
  settings.exclude = [hidden.id];
  await A.api('PUT', root + '/sharing', settings);
  assert.equal((await method('/sharing', settings)).status, 409);
  const view = await B.api('GET', route);
  assert.equal(view.live.length, 1);
  assert.equal(view.live[0].title, 'Main');
  assert.ok(!JSON.stringify(view).includes(hidden.id));
  assert.equal((await atB('/published/' + hidden.id)).status, 404);
  for (const item of [archived, hidden, other, fork]) assert.equal((await atB('/live/' + item.id)).status, 404);
  assert.deepEqual((await B.api('GET', route + live)).messages, [{ role: 'user', text: 'hello', ref: '1:0' }]);
  c.messages[1].status = 'done';
  c.messages[1].parts[0].text = 'done\npassword: marker-to-hide';
  const chat = (await read('read_chat', { convId: c.id, kind: 'live' })).result;
  assert.equal(chat.messages.length, 2);
  assert.doesNotMatch(JSON.stringify(chat), /internal|marker-to-hide/);
  assert.equal((await read('list_chats')).result.live.length, 1);
  assert.equal((await B.api('GET', route + '/chat-search?q=hello')).matches[0].ref, '1:0');
  for (const word of ['internal', 'marker-to-hide', 'Hidden']) assert.deepEqual((await B.api('GET', route + '/chat-search?q=' + word)).matches, []);
  const { item } = await host.app.uploads.save(Readable.from([Buffer.from('related')]), { name: 'notes.txt', type: 'text/plain' });
  c.messages[0].attachments = [{ id: item.id, name: item.name }];
  const media = '/media/' + c.id + '/' + item.id;
  assert.equal((await atB(media)).status, 404);
  await A.api('PATCH', member, { chats: 'media' });
  assert.equal((await atB(media)).text, 'related');
  const { task: issue } = await B.api('POST', route + '/tasks', { issue: true, title: 'check', source: { kind: 'live', convId: c.id, ref: '1:0' } });
  await A.api('PATCH', root + '/tasks/' + issue.id, { action: 'assign', assignee: invite.personId });
  await B.api('PATCH', route + '/tasks/' + issue.id, { action: 'comment', text: 'verified' });
  await B.api('PATCH', route + '/tasks/' + issue.id, { action: 'close' });
  const closed = (await A.api('GET', root)).team.tasks[0];
  assert.equal(closed.comments[0].text, 'verified');
  assert.equal(closed.status, 'done');
  await A.api('PATCH', member, { chats: 'none' });
  assert.equal((await atB(media)).status, 404);
  assert.deepEqual((await B.api('GET', route)).tasks[0].source, { kind: 'withdrawn' });
  await A.api('PATCH', member, { chats: 'inherit' });
  assert.equal((await read('project_info')).result.you.role, '可看');
  await assert.rejects(read('write_file', { path: 'test', content: 'x' }), /不支持/);
  await assert.rejects(write('add_task', { title: 'no' }), /只能查看/);
  await A.api('PATCH', member, { aiMode: 'edit' });
  const info = await read('project_info');
  assert.equal(info.result.you.role, '可编辑');
  assert.equal(info.untrusted, true);
  const path = 'work.txt';
  await write('write_file', { path, content: 'first' });
  const file = (await read('read_file', { path })).result;
  assert.match(JSON.stringify(file), /first/);
  await assert.rejects(write('write_file', { path, content: 'stale', mtimeMs: 1 }));
  await write('post_discussion', { text: 'ready' });
  assert.match((await read('list_discussion')).result.discussion[0].who, /Partner 的 AI/);
  const { id } = (await write('add_task', { title: 'Test' })).result.task;
  await write('claim_task', { id });
  await write('submit_task', { id, result: 'done' });
  assert.match((await A.api('GET', root)).team.activity[0].who, /Partner 的 AI/);
  await A.api('PATCH', member, { role: 'viewer', chats: 'snapshots' });
  await assert.rejects(write('post_discussion', { text: 'no' }), /只能查看/);
  assert.equal((await atB(live)).status, 404);
  await assert.rejects(read('read_chat', { convId: c.id, kind: 'live' }), /未共享/);
  const second = await A.api('POST', member + '/link', {});
  const joined = await request(host.port, 'POST', '/api/team/join', { body: { link: second.link } });
  const cookie = joined.headers['set-cookie'][0].split(';')[0];
  const key = (await request(host.port, 'POST', '/api/team/projects/' + project.id + '/key', { cookie })).json.key;
  const direct = () => request(host.port, 'POST', '/api/team/mcp', {
    headers: { Authorization: 'Bearer ' + key }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal((await direct()).status, 200);
  await A.api('PATCH', member, { aiMode: 'off', chats: 'inherit' });
  assert.equal((await direct()).status, 403);
  await assert.rejects(read('list_tasks'), /未开放/);
  assert.equal((await atB(live)).status, 200);
  c.projectId = 'other';
  assert.equal((await atB(live)).status, 404);
  c.projectId = project.id;
  await A.api('PUT', root + '/sharing', { ...settings, revision: 1, mode: 'selected', include: [fork.id] });
  assert.equal((await atB(live)).status, 404);
  assert.equal((await atB('/live/' + fork.id)).status, 200);
  const saved = await new TeamStore(a.dataDir).load();
  const old = saved.member(project.id, invite.personId);
  delete old.chats;
  assert.equal(saved.ownerView(project.id).members[0].chats, 'snapshots');
  assert.deepEqual(saved.sharing(project.id).include, [fork.id]);
  assert.equal(saved.member(project.id, invite.personId).aiMode, 'off');
  saved.close();
  await A.api('DELETE', member);
  await assert.rejects(read('list_files'), /撤销/);
  assert.equal((await call('list_workspaces')).mounts[0].inactive, true);
  await call('remove_workspace', { workspaceId });
  assert.deepEqual((await call('list_workspaces')).mounts, []);
});

test('site administration requires separate owner confirmation, is single use and revocable', async (t) => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  t.after(async () => { await ctx.app.close(); await dirs.cleanup(); });
  const A = await client(ctx);
  const route = '/api/administrators';
  const issue = { name: 'Admin', accessUntil: Date.now() + 60000, confirm: 'instance-admin' };
  assert.equal((await request(ctx.port, 'POST', route, { cookie: A.cookie, body: { ...issue, accessUntil: null } })).status, 400);
  assert.equal((await request(ctx.port, 'POST', route, { cookie: A.cookie, body: issue })).status, 403);
  const { admins, link } = await A.api('POST', route, { ...issue, password: ctx.password });
  assert.equal(admins.length, 1);
  assert.ok(admins[0].pending);
  const join = () => request(ctx.port, 'POST', route + '/join', { body: { link: link.slice(6) } });
  const response = await join();
  assert.equal(response.status, 200);
  assert.equal((await join()).status, 410);
  const cookie = response.headers['set-cookie'][0].split(';')[0];
  assert.ok(cookie !== A.cookie);
  assert.equal((await request(ctx.port, 'GET', '/api/projects', { cookie })).status, 200);
  assert.equal((await request(ctx.port, 'GET', '/api/session', { cookie })).json.admin.name, 'Admin');
  assert.equal((await request(ctx.port, 'POST', route, { cookie, body: issue })).status, 403);
  assert.equal((await request(ctx.port, 'POST', '/api/auth/sessions/revoke-others', { cookie, body: {} })).status, 403);
  assert.equal((await A.api('GET', route)).admins[0].pending, false);
  await A.api('DELETE', route + '/' + admins[0].id);
  assert.equal((await request(ctx.port, 'GET', '/api/projects', { cookie })).status, 401);
  assert.equal((await A.api('GET', '/api/session')).authenticated, true);
});
