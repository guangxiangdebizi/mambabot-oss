// When a Claude login ends, and signing in again from the page (sign-in-watch.js, claude-login.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountService } from '../src/account.js';
import { SignInWatch } from '../src/sign-in-watch.js';
import { client, makeDirs, request, startApp, until } from './helpers.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const quiet = { info() {}, warn() {}, error() {} };

test('one notice five days before a login ends and one a day before; a new login takes them back', async (t) => {
  const dirs = await makeDirs();
  t.after(() => dirs.cleanup());
  await mkdir(dirs.dataDir, { recursive: true });
  let now = Date.parse('2026-12-20T08:00:00Z');
  let ends = Date.parse('2026-12-27T16:23:58Z');
  const sent = [];
  const withdrawn = [];
  const asks = [];
  const notifications = { dispatch: async (n) => { sent.push(n); return { id: `n${sent.length}` }; }, withdraw: async (ids) => { withdrawn.push(...ids); } };
  const make = () => new SignInWatch({
    dataDir: dirs.dataDir, notifications, log: quiet, now: () => now, onPage: true, tasks: (id) => (id === 'claude' ? 3 : 0),
    logins: () => [{ id: 'claude', name: 'Claude', near: true, ends: async (how) => { asks.push(how); return ends; } }, { id: 'claude@pc', name: '电脑 Claude', near: false, ends: async () => null }],
  }).load();
  let watch = await make();
  await watch.check();
  assert.equal(sent.length, 0, 'more than a week to go');
  now = ends - 4 * DAY;
  await watch.check();
  await watch.check();
  watch = await make(); // a restart in between
  await watch.check();
  assert.deepEqual(sent.map((n) => [n.kind, n.severity, n.open]), [['sign_in_ends', 'normal', '~usage/claude']]);
  assert.match(sent[0].title, /^Claude 的登录 12月2[78]日 \d\d:\d\d 到期$/);
  assert.match(sent[0].body, /^还有 4 天，点开就能重新登录。到期后，用它的对话和 3 个定时任务都会失败。$/);
  now = ends - 20 * HOUR;
  await watch.check();
  await watch.check();
  assert.deepEqual(sent.map((n) => n.severity), ['normal', 'high']);
  assert.match(sent[1].body, /^还有 20 小时，/);
  assert.equal(await watch.endsOf('claude'), ends);
  assert.deepEqual(asks, [undefined, undefined, { again: true }, undefined, undefined, undefined, { again: true }, undefined, undefined], 'asked once more only before saying so');
  assert.equal(await watch.endsOf('claude@pc'), null);
  assert.deepEqual(withdrawn, []);
  ends += 30 * DAY;
  await watch.check();
  assert.deepEqual([withdrawn, sent.length], [['n1', 'n2'], 2]);
  now = ends - 2 * HOUR; // nobody looked for a month: only the last word
  await watch.check();
  assert.deepEqual([sent.length, sent[2].severity], [3, 'high']);
  now = ends + HOUR;
  await watch.check();
  assert.equal(sent.length, 3, 'over is over: the replies say so themselves');
});

test('the CLI is asked for the date once a day, and when its login was renewed; the credentials stay closed', async (t) => {
  const dirs = await makeDirs();
  const dir = join(dirs.root, 'claude-work');
  await mkdir(dir);
  Object.assign(process.env, { FAKE_CLAUDE_LOG: join(dirs.root, 'log'), FAKE_CLAUDE_ENDS: join(dirs.root, 'ends') });
  t.after(async () => { delete process.env.FAKE_CLAUDE_LOG; delete process.env.FAKE_CLAUDE_ENDS; await dirs.cleanup(); });
  const asked = async () => (await readFile(process.env.FAKE_CLAUDE_LOG, 'utf8')).split('\n').filter((l) => l.startsWith('auth-status')).length;
  const svc = new AccountService({ cfg: { claudeBin: process.execPath, claudePrefixArgs: [FAKE], claudeCwd: dirs.root }, log: quiet, dir });
  const [said, renewed] = ['2027-01-20T10:00:00.000Z', '2027-02-20T10:00:00.000Z'];
  await writeFile(process.env.FAKE_CLAUDE_ENDS, said);
  assert.equal(await svc.signInEnds(), Date.parse(said));
  await svc.signInEnds();
  assert.equal(await asked(), 1);
  await writeFile(process.env.FAKE_CLAUDE_ENDS, renewed);
  assert.equal(await svc.signInEnds(), Date.parse(said));
  await writeFile(join(dir, '.credentials.json'), '{ not even JSON');
  assert.equal(await svc.signInEnds(), Date.parse(renewed), 'the login was written again');
  await svc.signInEnds();
  assert.equal(await asked(), 2);
  svc.status.at -= DAY;
  await svc.signInEnds();
  assert.equal(await asked(), 3, 'a day later');
  // Before 2.1.41 `claude auth status` was a question to the model.
  process.env.FAKE_CLAUDE_VERSION = '2.1.40';
  t.after(() => { delete process.env.FAKE_CLAUDE_VERSION; });
  const old = new AccountService({ cfg: { claudeBin: process.execPath, claudePrefixArgs: [FAKE], claudeCwd: dirs.root }, log: quiet, dir });
  assert.deepEqual([await old.signInEnds(), old.takesLogin, await asked()], [null, false, 3]);
});

test('signing in again from the page: the address, the code, what went wrong, and the new date', async (t) => {
  const dirs = await makeDirs();
  const log = join(dirs.root, 'log');
  Object.assign(process.env, { FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_ENDS: join(dirs.root, 'ends') });
  const soon = new Date(Date.now() + 20 * HOUR).toISOString();
  await writeFile(process.env.FAKE_CLAUDE_ENDS, soon);
  const ctx = await startApp(dirs, { claudeWebLogin: true });
  t.after(async () => { delete process.env.FAKE_CLAUDE_LOG; delete process.env.FAKE_CLAUDE_ENDS; await ctx.app.close(); await dirs.cleanup(); });
  const { app, port } = ctx;
  const c = await client(ctx);
  const login = async () => (await c.api('GET', '/api/claude-login')).login;
  const post = (body) => c.api('POST', '/api/claude-login', body).then((r) => r.login);
  const at = (phase) => until(async () => { const l = await login(); return l.phase === phase && l; }, phase);
  assert.equal((await request(port, 'GET', '/api/claude-login')).status, 401);
  assert.equal((await c.api('GET', '/api/account?runtime=claude')).signIn.endsAt, soon);
  await app.claudeLogins.watch.check();
  const notices = () => app.notifications.list().items.filter((n) => n.kind === 'sign_in_ends');
  assert.deepEqual(notices().map((n) => [n.severity, n.read]), [['high', false]]);

  await assert.rejects(post({ action: 'start', runtime: 'codex' }), /400/);
  assert.equal((await post({ action: 'start', runtime: 'claude' })).phase, 'starting');
  const { url } = await at('awaiting_code');
  assert.equal(url, 'https://claude.ai/oauth/authorize?code=true&state=fake');
  assert.match(await readFile(log, 'utf8'), /auth-login --claudeai --email owner@example\.test/);
  await assert.rejects(post({ action: 'code', code: 'half' }), /中间的 #/);
  assert.equal((await login()).phase, 'awaiting_code', 'the address still holds');
  for (const [code, message] of [['wrong#state', /没有接受/], ['used-code#state', /没有接受/], ['no-network#state', /请重新开始。Claude Code 说：Login failed: connect ETIMEDOUT$/]]) {
    if ((await login()).phase === 'failed') { await post({ action: 'start', runtime: 'claude' }); await at('awaiting_code'); }
    await post({ action: 'code', code });
    assert.match((await at('failed')).message, message);
  }

  await post({ action: 'start', runtime: 'claude' });
  await at('awaiting_code');
  assert.equal((await post({ action: 'cancel' })).phase, 'idle');
  assert.equal(app.claudeLogins.login.child, null);

  await post({ action: 'start', runtime: 'claude' });
  await at('awaiting_code');
  await post({ action: 'code', code: 'good-code#unsaved' });
  assert.match((await at('failed')).message, /没有存下新的登录/);

  await post({ action: 'start', runtime: 'claude' });
  await at('awaiting_code');
  await post({ action: 'code', code: 'good-code#state' });
  const done = await at('done');
  assert.deepEqual([done.email, done.message], ['owner@example.test', '已重新登录 owner@example.test。']);
  assert.ok(Date.parse((await c.api('GET', '/api/account?runtime=claude')).signIn.endsAt) > Date.now() + 29 * DAY);
  await until(() => notices().every((n) => n.read), 'the notice is taken back');
});

test('unless the owner turned it on, the page only names the command', async (t) => {
  const dirs = await makeDirs();
  const second = join(dirs.root, 'claude-two');
  await mkdir(second);
  Object.assign(process.env, { FAKE_CLAUDE_LOG: join(dirs.root, 'log'), FAKE_CLAUDE_ENDS: join(dirs.root, 'ends') });
  await writeFile(process.env.FAKE_CLAUDE_ENDS, new Date(Date.now() + 20 * HOUR).toISOString());
  const ctx = await startApp(dirs, { claudeAccounts: [{ id: 'main', name: '主账号', dir: null }, { id: second, name: '第二个', dir: second }] });
  t.after(async () => { delete process.env.FAKE_CLAUDE_LOG; delete process.env.FAKE_CLAUDE_ENDS; await ctx.app.close(); await dirs.cleanup(); });
  const c = await client(ctx);
  const signIn = async (id) => (await c.api('GET', `/api/account?runtime=${encodeURIComponent(id)}`)).signIn;
  const [first, other] = [await signIn('claude:main'), await signIn(`claude:${second}`)];
  assert.equal(first.onPage, false);
  assert.ok(first.step.command.endsWith(' auth login') && !first.step.command.includes('CLAUDE_CONFIG_DIR'), first.step.command);
  assert.ok(other.step.command.includes('CLAUDE_CONFIG_DIR') && other.step.command.includes(second), other.step.command);
  await assert.rejects(c.api('POST', '/api/claude-login', { action: 'start', runtime: 'claude:main' }), /没有打开网页登录/);
  assert.ok(!(await readFile(process.env.FAKE_CLAUDE_LOG, 'utf8')).includes('auth-login'));
  await ctx.app.claudeLogins.watch.check();
  const [notice] = ctx.app.notifications.list().items.filter((n) => n.kind === 'sign_in_ends');
  assert.match(notice.body, /点开看怎么重新登录/);
});
