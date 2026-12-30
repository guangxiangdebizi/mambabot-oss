import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDirs, startApp, login, request } from './helpers.js';
import { legacyVisitText } from '../src/visit-legacy.js';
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

/** A conversation of plain messages, the author's and the reply in turn. */
async function say(ctx, title, texts, extra = {}) {
  const c = await ctx.app.store.create();
  Object.assign(c, { title, ...extra });
  for (const [i, text] of texts.entries()) {
    c.messages.push({ id: randomUUID(), role: i % 2 ? 'assistant' : 'user', parentId: c.leafId || null, status: 'done', parts: [{ type: 'text', text }] });
    c.leafId = c.messages.at(-1).id;
  }
  await ctx.app.store.saveNow(c);
  return c;
}

const setUp = async (t) => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  t.after(async () => { await ctx.app.close(); await dirs.cleanup(); });
  return { dirs, ctx, visits: new VisitStore(dirs) };
};

/** A visitor of a fresh batch: what the pages of one conversation or the list say. */
async function visitor(ctx, visits, scope) {
  await visits.issue(randomUUID(), ['Reader'], 86400000, scope);
  const [{ link }] = await visits.owner();
  const joined = await request(ctx.port, 'POST', '/api/visit/join', { body: { link: link.slice(6) } });
  const cookie = joined.headers['set-cookie'][0].split(';')[0];
  return (i = '') => request(ctx.port, 'GET', '/api/visit/conversations' + (i === '' ? '' : '/' + i), { cookie });
}

test('a value found in one conversation is hidden in the others, in titles and in texts', async (t) => {
  const { ctx, visits } = await setUp(t);
  await say(ctx, '登录问题', ['密码用 `DemoPass2026`，大小写都有', 'ok']);
  await say(ctx, 'Why does DemoPass2026 fail', ['I typed DemoPass2026 twice', 'Try again without spaces.']);
  await say(ctx, 'Weather', ['Will it rain?', 'No.']);
  const get = await visitor(ctx, visits, { withFindings: true });
  const { conversations } = (await get()).json;
  assert.deepEqual(conversations.map((c) => c.title).sort(), ['Weather', 'Why does [已隐藏] fail', '登录问题']);
  const read = async (title) => (await get(conversations.find((c) => c.title === title).id)).json.messages.map((m) => m.text);
  assert.deepEqual(await read('Why does [已隐藏] fail'), ['I typed [已隐藏] twice', 'Try again without spaces.']);
  assert.deepEqual(await read('登录问题'), ['[敏感行已隐藏]', 'ok']);
  assert.deepEqual(await read('Weather'), ['Will it rain?', 'No.']);
  const [batch] = await visits.batches();
  const stored = await readFile(join(visits.dir, batch, 'index.json'), 'utf8');
  assert.ok(!stored.includes('DemoPass2026'), 'the values themselves are not written down anywhere');
});

test('conversations with findings are left out by default, others by id or project', async (t) => {
  const { ctx, visits } = await setUp(t);
  const project = randomUUID();
  const card = await say(ctx, 'Form', ['张三 13800000000 a@b.co 110101199003070011 某路 1 号'], { projectId: project });
  await say(ctx, 'Quote', ['card 110101199003070011 once more'], { projectId: project });
  const plain = await say(ctx, 'Plain in the project', ['Hello'], { projectId: project });
  const other = await say(ctx, 'Elsewhere', ['密码长度：8 到 64 位']);
  const titles = async (scope) => (await visits.survey(scope)).index.map((c) => c.title).sort();
  assert.deepEqual(await titles(), ['Elsewhere', 'Plain in the project']);
  assert.deepEqual(await titles({ exclude: [other.id] }), ['Plain in the project']);
  assert.deepEqual(await titles({ projects: [project] }), ['Plain in the project']);
  assert.deepEqual(await titles({ projects: [project], withFindings: true, exclude: [plain.id, card.id] }), ['Quote']);
  await assert.rejects(visits.survey({ exclude: [randomUUID()] }), /No such conversation/, 'a wrong id must not pass for an exclusion');
  await assert.rejects(visits.survey({ projects: [randomUUID()] }), /No such conversation/);
  await assert.rejects(visits.issue(randomUUID(), ['A'], 1000, { projects: [project], exclude: [plain.id] }), /No conversations to share/);
  assert.deepEqual(await visits.owner(), []);

  // Absent from the list, which is also what the page searches, and from every index.
  const get = await visitor(ctx, visits, { exclude: [other.id] });
  const { conversations, count } = (await get()).json;
  assert.deepEqual([conversations.map((c) => c.title), count], [['Plain in the project'], 1]);
  for (const i of [1, 2, 3, card.id]) assert.equal((await get(i)).status, 404);
});

test('a visit from before the new rules keeps its frozen messages, read with the new rules', async (t) => {
  const { ctx, visits } = await setUp(t);
  const c = await say(ctx, 'Old', ['{"password":"Demo-pass-91%"}\nsee sk-demo-1234567890abcdef', 'token 用量很高', 'changed later']);
  const batch = randomUUID();
  const digest = (m) => createHash('sha256').update(JSON.stringify([{ role: m.role, text: legacyVisitText(m.parts[0].text) }])).digest('hex');
  await visits.issue(batch, ['Reader'], 86400000, { withFindings: true });
  await writeFile(join(visits.dir, batch, 'index.json'), JSON.stringify([
    { id: c.id, title: 'Log in with {"password":"Demo-pass-91%"}', updatedAt: c.updatedAt, items: c.messages.map((m) => ({ id: m.id, digest: digest(m) })) },
  ]));
  c.messages[2].parts[0].text = 'something else';
  await ctx.app.store.saveNow(c);
  assert.deepEqual((await visits.list({ batch }, ctx.app.store)).map((r) => r.title), ['[敏感行已隐藏]']);
  const { messages } = await visits.read({ batch }, 0, ctx.app.store);
  assert.deepEqual(messages.map((m) => m.text), ['[敏感行已隐藏]\nsee [已隐藏]', 'token 用量很高']);
});

const SCRIPT = fileURLToPath(new URL('../scripts/invite-readers.mjs', import.meta.url));
const invite = (dirs, ...args) => new Promise((resolve) => {
  execFile(process.execPath, [SCRIPT, ...args], { env: { ...process.env, AW_CONFIG_DIR: dirs.configDir, AW_DATA_DIR: dirs.dataDir } },
    (err, out, stderr) => resolve({ code: err?.code || 0, out, err: stderr }));
});

test('the invitation script: a dry run shows what was found but no value, and issues nothing', async (t) => {
  const { dirs, ctx, visits } = await setUp(t);
  const secret = await say(ctx, '密码：DemoPass2026 登录失败', ['`demo-user`：密码错误（`DemoPass2026`）']);
  const quote = await say(ctx, 'Again DemoPass2026', ['Hello']);
  const plain = await say(ctx, 'Plain', ['Hello']);
  const spare = await say(ctx, 'Spare', ['Hello']);

  const dry = await invite(dirs, '--all-existing', '--dry-run', '--exclude', spare.id);
  assert.equal(dry.code, 0, dry.err);
  const report = JSON.parse(dry.out);
  assert.ok(!(dry.out + dry.err).includes('DemoPass2026'));
  assert.deepEqual([report.dryRun, report.conversations, report.leftOut, report.commonValues], [true, 1, 3, 0]);
  assert.deepEqual(report.findings.sort((a, b) => a.quotes - b.quotes), [
    { id: secret.id, title: '[敏感行已隐藏]', found: { password: 2 }, quotes: 0, shared: false },
    { id: quote.id, title: 'Again [已隐藏]', found: {}, quotes: 1, shared: false },
  ]);
  await assert.rejects(access(visits.dir), 'nothing was written');
  assert.deepEqual(await visits.owner(), []);

  // The call people know, and the same batch once more.
  const batch = randomUUID();
  const issued = await invite(dirs, '--all-existing', batch, '24', 'Reader A', 'Reader B');
  assert.equal(issued.code, 0, issued.err);
  const done = JSON.parse(issued.out);
  assert.deepEqual([done.readers, done.invitations, done.conversations, done.withText, done.leftOut], [2, 2, 2, 2, 2]);
  assert.deepEqual(JSON.parse((await invite(dirs, '--all-existing', batch, '24', 'Reader A', 'Reader B')).out), done);
  assert.deepEqual((await visits.manifest(batch)).map((c) => c.id).sort(), [plain.id, spare.id].sort());
  const [{ link }] = await visits.owner();
  assert.ok(!issued.out.includes(link.slice(6)), 'codes are for the signed-in owner only');

  const masked = JSON.parse((await invite(dirs, '--all-existing', '--include-findings', '--exclude', plain.id, randomUUID(), '1', 'Reader')).out);
  assert.deepEqual([masked.conversations, masked.leftOut], [3, 1]);
});

test('the invitation script refuses what it does not understand', async (t) => {
  const { dirs, ctx, visits } = await setUp(t);
  const project = randomUUID();
  await say(ctx, 'Plain', ['Hello'], { projectId: project });
  for (const args of [[], [randomUUID(), '24', 'Reader'], ['--all-existing', randomUUID(), '24'], ['--all-existing', '--project', project, randomUUID(), '24', 'Reader'],
    ['--all-existing', '--exlude', 'x', randomUUID(), '24', 'Reader'], ['--all-existing', '--exclude', randomUUID(), randomUUID(), '24', 'Reader']]) {
    const { code, out } = await invite(dirs, ...args);
    assert.ok(code > 0 && !out, args.join(' '));
  }
  await assert.rejects(access(visits.dir));
  assert.equal(JSON.parse((await invite(dirs, '--project', project, '--dry-run')).out).conversations, 1);
});
