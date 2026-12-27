import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { makeDirs, startApp, login, request } from './helpers.js';
import { VisitStore, visitText } from '../src/visit-store.js';

async function add(ctx, title, extra = {}) {
  const c = await ctx.app.store.create();
  Object.assign(c, { title, ...extra });
  const u = { id: randomUUID(), role: 'user', parentId: null, parts: [{ type: 'text', text: 'Question' }] };
  const a = { id: randomUUID(), role: 'assistant', parentId: u.id, status: 'done', parts: [
    { type: 'text', text: 'Answer' }, { type: 'tool', name: 'excluded-tool', detail: 'never send this' },
    { type: 'file', attachment: { id: 'excluded', name: 'private.png' } },
    { type: 'followup', text: 'Followup' }, { type: 'followup', text: 'draft', undelivered: true },
  ] };
  c.messages.push(u, a);
  c.leafId = a.id;
  await ctx.app.store.saveNow(c);
  return c;
}

test('two one-use text visitors see the frozen scope only; one can be revoked without ending the other', async (t) => {
  const dirs = await makeDirs();
  const start = () => startApp(dirs, { conversationCacheBytes: 0 });
  let ctx = await start();
  t.after(async () => { await ctx.app.close(); await dirs.cleanup(); });
  const owner = await login(ctx.port, ctx.password);
  const ungrouped = await add(ctx, 'Ungrouped');
  await add(ctx, 'Archived', { archived: true, projectId: randomUUID() });
  const visits = new VisitStore(dirs);
  const batch = randomUUID();
  const issue = () => visits.issue(batch, ['Reader A', 'Reader B'], 86400000);
  const rows = await issue();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].count, 2);
  assert.equal(rows[0].expiresAt - rows[0].createdAt, 86400000);
  assert.deepEqual(await issue(), rows);
  const ownerList = () => request(ctx.port, 'GET', '/api/visit-invitations', { cookie: owner });
  const invites = (await ownerList()).json.invitations;
  assert.equal(invites.length, 2);
  assert.ok(invites[0].link !== invites[1].link);
  const join = (i) => request(ctx.port, 'POST', '/api/visit/join', { body: { link: invites[i].link.slice(6) } });
  const attempts = await Promise.all([join(0), join(0)]);
  assert.deepEqual(attempts.map((x) => x.status).sort(), [200, 410]);
  const cookieOf = (r) => r.headers['set-cookie'][0].split(';')[0];
  const a = cookieOf(attempts.find((x) => x.status === 200));
  const b = cookieOf(await join(1));
  assert.ok(a !== b);
  assert.equal(await visits.canReopen(a.split('=')[1], invites[0].link.slice(6)), true);
  assert.equal(await visits.canReopen(b.split('=')[1], invites[0].link.slice(6)), false);
  assert.equal((await ownerList()).json.invitations.filter((x) => x.link).length, 0);
  for (const path of ['/api/projects', '/api/team/me', '/api/visit-invitations', '/api/conversations', '/api/administrators']) {
    assert.equal((await request(ctx.port, 'GET', path, { cookie: a })).status, 401, path);
  }
  const path = '/api/visit/conversations';
  const get = (cookie, suffix = '') => request(ctx.port, 'GET', path + suffix, { cookie });
  assert.equal((await get(owner)).status, 410);
  assert.equal((await request(ctx.port, 'POST', path, { cookie: a, body: {} })).status, 403);
  const newer = await add(ctx, 'Not invited');
  const c = ctx.app.store.get(ungrouped.id);
  c.messages.push({ id: randomUUID(), parentId: c.leafId, role: 'user', parts: [{ type: 'text', text: 'New question' }] });
  c.leafId = c.messages.at(-1).id;
  await ctx.app.store.saveNow(c);
  const list = (await get(a)).json.conversations;
  assert.deepEqual(list.map((x) => x.title).sort(), ['Archived', 'Ungrouped']);
  const detail = '/' + list.find((x) => x.title === 'Ungrouped').id;
  const texts = async (visitor) => (await get(visitor, detail)).json.messages.map((m) => m.text);
  assert.deepEqual(await texts(b), ['Question', 'Answer', 'Followup']);
  assert.ok(!(await get(a, detail)).text.includes('excluded'));
  assert.equal((await get(b, '/' + newer.id)).status, 404);
  await ctx.app.close();
  ctx = await start();
  assert.deepEqual(await texts(a), ['Question', 'Answer', 'Followup']);
  const changed = ctx.app.store.get(ungrouped.id);
  changed.messages[1].parts[0].text = 'Not part of the invite';
  await ctx.app.store.saveNow(changed);
  assert.deepEqual(await texts(b), ['Question']);
  const remove = '/api/visit-invitations/' + invites[0].id;
  assert.equal((await request(ctx.port, 'DELETE', remove, { cookie: owner })).status, 200);
  assert.equal((await get(a)).status, 410);
  assert.equal((await get(b)).status, 200);
  assert.equal((await request(ctx.port, 'POST', '/api/visit/logout', { cookie: b, body: {} })).status, 200);
  assert.equal((await get(b)).status, 410);
});

test('deadline is absolute for unused invitations and redeemed readers', async (t) => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  t.after(async () => { await ctx.app.close(); await dirs.cleanup(); });
  await add(ctx, 'First');
  let now = Date.now();
  const visits = new VisitStore(dirs, { now: () => now });
  await visits.issue(randomUUID(), ['A', 'B'], 5000);
  const [a, b] = (await visits.owner()).map((v) => v.link.slice(6));
  const active = await visits.redeem(a);
  assert.ok(await visits.session(active.cookie));
  now += 5000;
  assert.equal(await visits.session(active.cookie), undefined);
  assert.equal(await visits.redeem(b), null);
  assert.deepEqual(await visits.owner(), []);
});

test('visit projection strips system notes, invitation links, credential-like fields and URL queries', () => {
  const hidden = ['password: hiddenValue', '验证码为 123456', '<mambabot-rules>hiddenValue</mambabot-rules>',
    'https://example.test/team#hiddenValue', 'https://example.test/file?code=hiddenValue', 'Authorization: Bearer hiddenValue'];
  for (const value of hidden) assert.doesNotMatch(visitText(value), /hiddenValue|123456/);
});
