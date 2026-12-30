import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { client, makeDirs, request, startApp } from './helpers.js';
import { visitMessages } from '../src/visit-text.js';

test('copies shared with a project hide values, whichever copy gave them away, and so do older copies', async (t) => {
  const dirs = await makeDirs();
  let ctx = await startApp(dirs);
  t.after(async () => { await ctx.app.close(); await dirs.cleanup(); });
  const owner = await client(ctx);
  const { project } = await owner.api('POST', '/api/projects', { name: 'Shared' });
  const team = `/api/projects/${project.id}/team`;
  const { link } = await owner.api('POST', `${team}/members`, { name: 'Guest', role: 'viewer' });
  const joined = await request(ctx.port, 'POST', '/api/team/join', { body: { link } });
  const cookie = joined.headers['set-cookie'][0].split(';')[0];
  const member = async (path) => (await request(ctx.port, 'GET', `/api/team/projects/${project.id}${path}`, { cookie })).json;
  const chat = async (title, ...texts) => {
    const c = await ctx.app.store.create();
    Object.assign(c, { title, projectId: project.id });
    for (const text of texts) c.messages.push({ id: randomUUID(), role: 'user', parentId: c.messages.at(-1)?.id || null, parts: [{ type: 'text', text }] });
    c.leafId = c.messages.at(-1).id;
    await ctx.app.store.saveNow(c);
    return c;
  };
  const texts = async (c) => (await member(`/published/${c.id}`)).messages.map((m) => m.text);

  // Shared first, and at that time nothing said that this is a password.
  const quote = await chat('DemoPass2026 不对', '我试了 DemoPass2026', '张三 110101199003070011 某路 1 号');
  await owner.api('PUT', `${team}/published/${quote.id}`, {});
  assert.deepEqual(await texts(quote), ['我试了 DemoPass2026', '[敏感行已隐藏]']);
  const at = (await member('')).published[0].at;
  const label = await chat('Accounts', '{"email":"a@b.co","password":"Demo-pass-91%"}', '密码用 `DemoPass2026`，大小写都有', '密码：必填');
  await owner.api('PUT', `${team}/published/${label.id}`, {});
  assert.deepEqual(await texts(label), ['[敏感行已隐藏]', '[敏感行已隐藏]', '密码：必填']);
  assert.deepEqual(await texts(quote), ['我试了 [已隐藏]', '[敏感行已隐藏]']);
  // One shared later knows it as well, although the first copies no longer hold the value.
  const later = await chat('Later', 'DemoPass2026 and Demo-pass-91% again');
  await owner.api('PUT', `${team}/published/${later.id}`, {});
  assert.deepEqual(await texts(later), ['[已隐藏] and [已隐藏] again']);
  const listed = (await member('')).published;
  assert.deepEqual(listed.map((x) => x.title), ['Later', 'Accounts', '[已隐藏] 不对']);
  assert.equal(listed[2].at, at, 'a copy that only lost a value is not a new copy');
  const stored = await readFile(join(dirs.dataDir, 'team.json'), 'utf8');
  assert.doesNotMatch(stored, /DemoPass2026|Demo-pass-91|110101199003070011/);
  await owner.api('DELETE', `${team}/published/${later.id}`);
  assert.equal((await request(ctx.port, 'GET', `/api/team/projects/${project.id}/published/${later.id}`, { cookie })).status, 404);

  const empty = await chat('Empty', '<mambabot-rules>only this</mambabot-rules>');
  assert.equal((await request(ctx.port, 'PUT', `${team}/published/${empty.id}`, { cookie: owner.cookie, body: {} })).status, 400);

  // A copy from an earlier version was stored as it stood.
  const old = randomUUID();
  await ctx.app.close();
  const file = join(dirs.dataDir, 'team.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  saved.projects[project.id].published.unshift({ convId: old, at: new Date().toISOString(), title: '密码：DemoPass2027',
    messages: [{ role: 'user', text: 'see\n密码：DemoPass2027' }] });
  await writeFile(file, JSON.stringify(saved));
  ctx = await startApp(dirs);
  assert.equal((await member('')).published[0].title, '[敏感行已隐藏]');
  assert.deepEqual((await member(`/published/${old}`)).messages, [{ role: 'user', text: 'see\n[敏感行已隐藏]' }]);
});

test('one conversation as a visitor reads it: values, places of the entries and attachments', () => {
  const conv = { leafId: 'b', messages: [
    { id: 'a', role: 'user', parentId: null, attachments: [{ id: 'f1', name: '密码：DemoPass2026.txt' }], parts: [{ type: 'text', text: '用 DemoPass2026 登录' }] },
    { id: 'b', role: 'assistant', parentId: 'a', status: 'done', media: { 'chart.png': { id: 'f2', name: 'chart.png' } }, parts: [
      { type: 'text', text: '密码是 `DemoPass2026`' }, { type: 'followup', text: 'and now?' }, { type: 'text', text: 'see chart.png' }] },
  ] };
  assert.deepEqual(visitMessages(conv), [
    { role: 'user', text: '用 [已隐藏] 登录' }, { role: 'assistant', text: '[敏感行已隐藏]' }, { role: 'user', text: 'and now?' }, { role: 'assistant', text: 'see chart.png' },
  ]);
  const full = visitMessages(conv, { references: true, media: true });
  assert.deepEqual(full.map((m) => m.ref), ['a:0', 'b:0', 'b:1', 'b:2']);
  assert.deepEqual(full.map((m) => m.files?.map((f) => f.id)), [['f1'], undefined, undefined, ['f2']]);
  assert.ok(!JSON.stringify(full).includes('DemoPass2026'));
});
